// Codex's Computer Use, exposed to other MCP clients (Claude Code, Cursor, ...).
//
// Codex starts its own Computer Use service (it only runs under a program OpenAI signed). This bridge never
// copies or ships any of it: it starts the user's installed Codex as `codex app-server`, opens an ephemeral
// thread without starting a model turn, finds the Computer Use MCP server with `mcpServerStatus/list` and
// forwards tool calls with `mcpServer/tool/call`. No OpenAI model runs; the calling agent decides every step.
import type { CodexRpcPeer } from "./app-server.ts";

/** Codex's Computer Use plugin and its MCP server (codex-cli 0.166+, macOS). */
const PLUGIN_MARK = "unified-computer-use";
const KNOWN_SERVER = "cua_repl";
/** Our tool name → Codex's tool. `turn_ended` is Codex's own bookkeeping and stays hidden. */
const TOOL_MAP: Readonly<Record<string, string>> = { computer_use: "js", computer_use_reset: "js_reset" };
const TURN_ENDED = "turn_ended";
const CALL_LIMIT_MS = 120_000;
/** Codex's Computer Use shows "using your Mac" until its turn ends. The bridge never starts a model turn, so it
 * ends the session itself this long after the last call. */
export const IDLE_MS = 60_000;
const TURN_ENDED_LIMIT_MS = 5_000;
/** The Computer Use service answers one client at a time; a concurrent call fails with this text before anything
 * ran, and is tried again after a short wait. */
const BUSY_TEXT = "native pipe closed before response";
const BUSY_RETRIES = 2;
const BUSY_RETRY_MS = 2_000;

const COMPUTER_USE_LEAD =
  "Codex Computer Use on this Mac: sees and operates any app, run by Codex's own program (no OpenAI model; you decide every step). " +
  "Browsers: Codex's browser-tab API (createBrowserTab/getBrowser/getTab) only works inside the Codex or ChatGPT app; " +
  "here, operate the browser as a normal app instead, e.g. `await cua.getApp(\"Google Chrome\")`.";
const RESET_LEAD = "Codex Computer Use: resets the JavaScript state of computer_use.";

type Json = Record<string, unknown>;
export type ServerInfo = Readonly<{ name: string; tools?: Readonly<Record<string, { description?: string; inputSchema?: unknown }>> }>;
export type BridgeTool = Readonly<{ name: string; description: string; inputSchema: Readonly<Json> }>;
export type BridgeResult = Readonly<{ content: readonly unknown[]; isError?: boolean }>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseServers(value: unknown): { servers: ServerInfo[]; nextCursor: string | undefined } {
  const data = isObject(value) && Array.isArray(value["data"]) ? value["data"] : [];
  const servers = data.flatMap((entry): ServerInfo[] => {
    if (!isObject(entry) || typeof entry["name"] !== "string") return [];
    const tools = isObject(entry["tools"]) ? (entry["tools"] as ServerInfo["tools"]) : undefined;
    return [{ name: entry["name"], ...(tools === undefined ? {} : { tools }) }];
  });
  const cursor = isObject(value) && typeof value["nextCursor"] === "string" && value["nextCursor"] !== "" ? value["nextCursor"] : undefined;
  return { servers, nextCursor: cursor };
}

/** The Computer Use server among Codex's MCP servers: the known name, else the one whose tools name the plugin. */
export function findComputerUseServer(servers: readonly ServerInfo[]): ServerInfo | undefined {
  const hasJs = (server: ServerInfo): boolean => server.tools?.["js"] !== undefined;
  return servers.find(server => server.name === KNOWN_SERVER && hasJs(server))
    ?? servers.find(server => hasJs(server) && Object.values(server.tools ?? {}).some(tool => (tool.description ?? "").includes(PLUGIN_MARK)));
}

/** Some MCP clients drop the whole tool list when one input schema is not an object schema. */
function objectSchema(value: unknown): Readonly<Json> {
  if (isObject(value) && value["type"] === "object") return value;
  return { type: "object", properties: {}, additionalProperties: false };
}

export function toolsOf(server: ServerInfo): readonly BridgeTool[] {
  return Object.entries(TOOL_MAP).flatMap(([name, codexName]) => {
    const tool = server.tools?.[codexName];
    if (tool === undefined) return [];
    const lead = name === "computer_use" ? COMPUTER_USE_LEAD : RESET_LEAD;
    const description = `${lead} After a minute without a call the session ends and the next call starts fresh. ${tool.description ?? ""}`.trim();
    return [{ name, description, inputSchema: objectSchema(tool.inputSchema) }];
  });
}

function errorResult(message: string): BridgeResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Codex did not answer within ${String(ms / 1000)} s`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function turnedAway(result: BridgeResult): boolean {
  return result.isError === true && result.content.some(item => isObject(item) && item["type"] === "text" && typeof item["text"] === "string" && item["text"].includes(BUSY_TEXT));
}

type Session = Readonly<{ peer: CodexRpcPeer; threadId: string; server: ServerInfo; turnId: string }>;

/** The tool list kept between MCP sessions, so a new chat does not start Codex just to list two tools. */
export type ToolCache = Readonly<{
  read: () => Promise<readonly BridgeTool[] | undefined>;
  write: (tools: readonly BridgeTool[]) => Promise<void>;
}>;

export type ComputerUseBridge = Readonly<{
  list(): Promise<readonly BridgeTool[]>;
  call(name: string, args: unknown): Promise<BridgeResult>;
  /** Ends Codex's turn and closes the app-server; resolves when done (or after a short limit). */
  close(turnEndedLimitMs?: number): Promise<void>;
}>;

/** One Codex app-server while the agent works with it: opened on the first call, and ended (turn end reported to
 * Computer Use, app-server closed) after a minute without calls, when the MCP session ends, or when Codex ended. */
export function createComputerUseBridge(options: Readonly<{
  open: () => Promise<CodexRpcPeer>;
  folder: string;
  clientVersion: string;
  callLimitMs?: number;
  idleMs?: number;
  toolCache?: ToolCache;
  /** Runs one call while no other Computer Use call on this Mac runs (a lock shared across processes). */
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  busyRetryMs?: number;
}>): ComputerUseBridge {
  let session: Promise<Session> | undefined;
  const upSessions = new WeakMap<Promise<Session>, Session>();
  let sessions = 0;
  let busy = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stopIdle = (): void => { if (idle !== undefined) clearTimeout(idle); idle = undefined; };
  // The app Codex asked about during the current call, if any (filled by the request handler).
  let declined: string | undefined;
  const takeDeclined = (): string | undefined => { const app = declined; declined = undefined; return app; };

  const prepare = async (peer: CodexRpcPeer): Promise<Session> => {
    peer.onRequest((method, params) => {
      // Never approve anything on the user's behalf.
      if (method === "mcpServer/elicitation/request") {
        const meta = isObject(params) && isObject(params["_meta"]) ? params["_meta"] : undefined;
        const appName = meta !== undefined && typeof meta["app_name"] === "string" ? meta["app_name"] : undefined;
        const message = isObject(params) && typeof params["message"] === "string" ? params["message"] : undefined;
        declined = appName ?? message ?? "an app";
        return { action: "decline" };
      }
      return { decision: "decline" };
    });
    await peer.request("initialize", {
      clientInfo: { name: "codex_computer_use_mcp", title: "codex-computer-use-mcp", version: options.clientVersion },
      capabilities: { experimentalApi: true },
    });
    peer.notify("initialized");
    const started = await peer.request("thread/start", { cwd: options.folder, ephemeral: true });
    const thread = isObject(started) && isObject(started["thread"]) ? started["thread"] : undefined;
    const threadId = thread !== undefined && typeof thread["id"] === "string" && thread["id"] !== "" ? thread["id"] : undefined;
    if (threadId === undefined) throw new Error("Codex did not start a thread");
    const servers: ServerInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const listed = parseServers(await peer.request("mcpServerStatus/list", {
        threadId, detail: "toolsAndAuthOnly", limit: 100, ...(cursor === undefined ? {} : { cursor }),
      }));
      servers.push(...listed.servers);
      cursor = listed.nextCursor;
      if (cursor === undefined || findComputerUseServer(servers) !== undefined) break;
    }
    const server = findComputerUseServer(servers);
    if (server === undefined) {
      throw new Error("Codex Computer Use is not set up on this Mac. Install the Computer Use plugin in the Codex app first.");
    }
    sessions += 1;
    await options.toolCache?.write(toolsOf(server)).catch(() => undefined);
    return { peer, threadId, server, turnId: `codex-computer-use-mcp-${threadId}-${String(sessions)}` };
  };

  const start = async (): Promise<Session> => {
    const peer = await options.open();
    // A Codex that did not get ready is not left running.
    try { return await prepare(peer); } catch (error: unknown) { peer.close(); throw error; }
  };

  // Tells Computer Use that the turn is over (Codex itself does this from its Stop hook), then closes the
  // app-server and with it Codex's Computer Use processes.
  const end = async (turnEndedLimitMs = TURN_ENDED_LIMIT_MS): Promise<void> => {
    stopIdle();
    const current = session;
    session = undefined;
    if (current === undefined) return;
    const value = upSessions.get(current);
    // A Codex still starting has run no tool, so no turn is open: it is closed as soon as it is up.
    if (value === undefined) { void current.then(late => { late.peer.close(); }, () => undefined); return; }
    if (value.server.tools?.[TURN_ENDED] !== undefined) {
      await withLimit(value.peer.request("mcpServer/tool/call", {
        threadId: value.threadId, server: value.server.name, tool: TURN_ENDED,
        arguments: { hook_event_name: "Stop", session_id: value.threadId, turn_id: value.turnId },
      }), turnEndedLimitMs).catch(() => undefined);
    }
    value.peer.close();
  };

  const arm = (): void => {
    stopIdle();
    if (busy > 0 || session === undefined) return;
    idle = setTimeout(() => { void end(); }, options.idleMs ?? IDLE_MS);
    idle.unref();
  };

  const ready = (): Promise<Session> => {
    if (session === undefined) {
      const opened = start();
      session = opened;
      opened.then(value => {
        upSessions.set(opened, value);
        void value.peer.closed.then(() => { if (session === opened) { session = undefined; stopIdle(); } });
      }, () => { if (session === opened) session = undefined; });
    }
    return session;
  };

  async function callTool(codexName: string, args: unknown): Promise<BridgeResult> {
    let current: Session;
    try { current = await ready(); } catch (error: unknown) { return errorResult(error instanceof Error ? error.message : "Codex could not start"); }
    takeDeclined();
    try {
      const raw = await withLimit(current.peer.request("mcpServer/tool/call", {
        threadId: current.threadId, server: current.server.name, tool: codexName,
        arguments: isObject(args) ? args : {},
      }), options.callLimitMs ?? CALL_LIMIT_MS);
      const content = isObject(raw) && Array.isArray(raw["content"]) ? (raw["content"] as unknown[]) : [];
      const isError = isObject(raw) && raw["isError"] === true;
      const app = takeDeclined();
      if (app !== undefined) {
        return {
          content: [...content, { type: "text", text: `Codex asked to allow ${app}. This bridge never approves apps on the user's behalf: ask the user to allow it once in the Codex app, then try again.` }],
          isError: true,
        };
      }
      return isError ? { content, isError } : { content };
    } catch (error: unknown) {
      return errorResult(`Codex Computer Use failed: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`);
    }
  }

  /** One call at a time on this Mac, and a call the busy service turned away is tried again. */
  async function callQueued(codexName: string, args: unknown): Promise<BridgeResult> {
    const exclusive = options.exclusive ?? (<T>(work: () => Promise<T>): Promise<T> => work());
    for (let attempt = 0; ; attempt += 1) {
      const result = await exclusive(() => callTool(codexName, args));
      if (attempt >= BUSY_RETRIES || !turnedAway(result)) return result;
      await new Promise(resolve => setTimeout(resolve, options.busyRetryMs ?? BUSY_RETRY_MS));
    }
  }

  return {
    async list() {
      const cached = await options.toolCache?.read().catch(() => undefined);
      if (cached !== undefined && cached.length > 0) return cached;
      busy += 1;
      try { return toolsOf((await ready()).server); } finally { busy -= 1; arm(); }
    },
    async call(name, args) {
      const codexName = TOOL_MAP[name];
      if (codexName === undefined) return errorResult(`Unknown tool: ${name}`);
      busy += 1;
      stopIdle();
      try { return await callQueued(codexName, args); } finally { busy -= 1; arm(); }
    },
    close: turnEndedLimitMs => end(turnEndedLimitMs),
  };
}
