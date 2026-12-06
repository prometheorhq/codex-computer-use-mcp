import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { childEnvironment, findCodex, type CodexRpcPeer } from "../src/app-server.ts";
import { createComputerUseBridge, findComputerUseServer, toolsOf, type ServerInfo } from "../src/bridge.ts";
import { createLock } from "../src/lock.ts";
import { handleMcp } from "../src/mcp.ts";

const CUA: ServerInfo = {
  name: "cua_repl",
  tools: {
    js: { description: "Run JavaScript (unified-computer-use)", inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } },
    js_reset: { description: "Reset", inputSchema: { type: "object", properties: {} } },
    turn_ended: { description: "internal" },
  },
};

type Call = { method: string; params: unknown };

function fakePeer(options: {
  servers?: ServerInfo[];
  toolCall?: (params: Record<string, unknown>, ask: (method: string, params: unknown) => unknown) => unknown;
} = {}): { peer: CodexRpcPeer; calls: Call[]; notified: string[]; closed: () => boolean } {
  const calls: Call[] = [];
  const notified: string[] = [];
  let isClosed = false;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  let handler: (method: string, params: unknown) => unknown = () => null;
  const peer: CodexRpcPeer = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === "initialize") return { userAgent: "fake" };
      if (method === "thread/start") return { thread: { id: "thread-1" } };
      if (method === "mcpServerStatus/list") return { data: options.servers ?? [CUA], nextCursor: null };
      if (method === "mcpServer/tool/call") {
        const p = params as Record<string, unknown>;
        if (p["tool"] === "turn_ended") return { content: [] };
        return options.toolCall?.(p, handler) ?? { content: [{ type: "text", text: `ran ${String(p["tool"])}` }] };
      }
      throw new Error(`unexpected ${method}`);
    },
    notify(method) { notified.push(method); },
    onRequest(next) { handler = next; },
    closed,
    close() { isClosed = true; resolveClosed(); },
  };
  return { peer, calls, notified, closed: () => isClosed };
}

test("finds Codex's Computer Use server by name or by plugin mark", () => {
  assert.equal(findComputerUseServer([{ name: "other" }, CUA])?.name, "cua_repl");
  const renamed: ServerInfo = { name: "computer-use", tools: { js: { description: "from unified-computer-use" } } };
  assert.equal(findComputerUseServer([{ name: "x", tools: { js: { description: "unrelated" } } }, renamed])?.name, "computer-use");
  assert.equal(findComputerUseServer([{ name: "x" }]), undefined);
});

test("exposes computer_use and computer_use_reset only, with object schemas", () => {
  const tools = toolsOf({ name: "cua_repl", tools: { js: { inputSchema: { type: "string" } }, js_reset: {}, turn_ended: {} } });
  assert.deepEqual(tools.map(tool => tool.name), ["computer_use", "computer_use_reset"]);
  for (const tool of tools) assert.equal(tool.inputSchema["type"], "object");
  assert.match(tools[0]?.description ?? "", /getApp\("Google Chrome"\)/);
});

test("a call starts an ephemeral thread without a model turn and forwards to Codex", async () => {
  const fake = fakePeer();
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test", idleMs: 10_000 });
  const result = await bridge.call("computer_use", { code: "await cua.getState();" });
  assert.deepEqual(result, { content: [{ type: "text", text: "ran js" }] });
  assert.deepEqual(fake.calls.map(call => call.method), ["initialize", "thread/start", "mcpServerStatus/list", "mcpServer/tool/call"]);
  assert.deepEqual(fake.calls[1]?.params, { cwd: "/tmp", ephemeral: true });
  assert.deepEqual(fake.notified, ["initialized"]);
  assert.ok(!fake.calls.some(call => call.method === "turn/start"), "never starts a model turn");
  await bridge.close();
  const last = fake.calls.at(-1)?.params as Record<string, unknown>;
  assert.equal(last["tool"], "turn_ended");
  assert.ok(fake.closed());
});

test("never approves on the user's behalf", async () => {
  const fake = fakePeer({
    toolCall: (_params, ask) => {
      const answer = ask("mcpServer/elicitation/request", { message: "Allow?", _meta: { app_name: "Finder" } });
      assert.deepEqual(answer, { action: "decline" });
      assert.deepEqual(ask("item/commandExecution/requestApproval", {}), { decision: "decline" });
      return { content: [] };
    },
  });
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test" });
  const result = await bridge.call("computer_use", { code: "x" });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Codex asked to allow Finder/);
  await bridge.close();
});

test("a call the busy service turned away is tried again", async () => {
  let attempts = 0;
  const fake = fakePeer({
    toolCall: () => {
      attempts += 1;
      return attempts < 2 ? { content: [{ type: "text", text: "native pipe closed before response" }], isError: true } : { content: [{ type: "text", text: "ok" }] };
    },
  });
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test", busyRetryMs: 1 });
  const result = await bridge.call("computer_use", { code: "x" });
  assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
  assert.equal(attempts, 2);
  await bridge.close();
});

test("says clearly when Computer Use is not set up in Codex", async () => {
  const fake = fakePeer({ servers: [{ name: "github", tools: { search: {} } }] });
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test" });
  const result = await bridge.call("computer_use", { code: "x" });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /not set up/);
  assert.ok(fake.closed(), "a Codex that did not get ready is not left running");
});

test("ends Codex's turn after the idle time", async () => {
  const fake = fakePeer();
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test", idleMs: 20 });
  await bridge.call("computer_use", { code: "x" });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.ok(fake.closed());
  assert.equal((fake.calls.at(-1)?.params as Record<string, unknown>)["tool"], "turn_ended");
});

test("lists from the cache without starting Codex", async () => {
  let opened = 0;
  const bridge = createComputerUseBridge({
    open: async () => { opened += 1; return fakePeer().peer; },
    folder: "/tmp", clientVersion: "test",
    toolCache: { read: async () => toolsOf(CUA), write: async () => undefined },
  });
  assert.deepEqual((await bridge.list()).map(tool => tool.name), ["computer_use", "computer_use_reset"]);
  assert.equal(opened, 0);
});

test("MCP handler: initialize, tools/list, tools/call, notifications, errors", async () => {
  const fake = fakePeer();
  const bridge = createComputerUseBridge({ open: async () => fake.peer, folder: "/tmp", clientVersion: "test" });
  const init = await handleMcp(bridge, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, "0.1.0");
  assert.equal((init?.["result"] as Record<string, unknown>)["protocolVersion"], "2025-03-26");
  assert.equal(await handleMcp(bridge, { jsonrpc: "2.0", method: "notifications/initialized" }, "0.1.0"), undefined);
  const list = await handleMcp(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" }, "0.1.0");
  assert.equal(((list?.["result"] as Record<string, unknown>)["tools"] as unknown[]).length, 2);
  const call = await handleMcp(bridge, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "computer_use", arguments: { code: "x" } } }, "0.1.0");
  assert.deepEqual(call?.["result"], { content: [{ type: "text", text: "ran js" }] });
  const unknown = await handleMcp(bridge, { jsonrpc: "2.0", id: 4, method: "resources/list" }, "0.1.0");
  assert.equal((unknown?.["error"] as Record<string, unknown>)["code"], -32601);
  await bridge.close();
});

test("Codex gets no other provider's keys", () => {
  const env = childEnvironment({ HOME: "/h", PATH: "/bin", ANTHROPIC_API_KEY: "secret", OPENAI_API_KEY: "secret", LC_ALL: "C", CODEX_HOME: "/c" });
  assert.deepEqual(env, { HOME: "/h", PATH: "/bin", LC_ALL: "C", CODEX_HOME: "/c" });
});

test("prefers a configured Codex, then the app-bundled one, then PATH", () => {
  assert.equal(findCodex({ CODEX_COMPUTER_USE_CODEX_PATH: "/x/codex" }, () => false), "/x/codex");
  assert.equal(findCodex({}, path => path.startsWith("/Applications/ChatGPT.app")), "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  assert.equal(findCodex({}, () => false), "codex");
});

test("the lock serializes calls across holders and clears stale locks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cu-lock-"));
  const path = join(dir, "call.lock");
  const lock = createLock(path, { pollMs: 5 });
  const order: string[] = [];
  await Promise.all([
    lock(async () => { order.push("a-start"); await new Promise(resolve => setTimeout(resolve, 30)); order.push("a-end"); }),
    lock(async () => { order.push("b-start"); order.push("b-end"); }),
  ]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
  await writeFile(path, "999999 old\n");
  const stale = createLock(path, { pollMs: 5, staleMs: -1 });
  assert.equal(await stale(async () => "ran"), "ran");
});
