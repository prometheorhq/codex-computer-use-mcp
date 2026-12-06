// Entry point: an MCP server on stdio that serves Codex's Computer Use.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { findCodex, spawnCodexAppServer } from "./app-server.ts";
import { createComputerUseBridge, type BridgeTool, type ToolCache } from "./bridge.ts";
import { createLock } from "./lock.ts";
import { handleMcp } from "./mcp.ts";

export const VERSION = "0.1.0";

function stateDirectory(): string {
  return process.env["CODEX_COMPUTER_USE_STATE_DIR"] ?? join(homedir(), ".cache", "codex-computer-use-mcp");
}

function fileToolCache(directory: string): ToolCache {
  const path = join(directory, "tools.json");
  return {
    async read() {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      return Array.isArray(parsed) ? (parsed as BridgeTool[]) : undefined;
    },
    async write(tools) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path, `${JSON.stringify(tools)}\n`, { mode: 0o600 });
    },
  };
}

async function serve(): Promise<void> {
  const directory = stateDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => undefined);
  const codex = findCodex();
  const bridge = createComputerUseBridge({
    open: async () => spawnCodexAppServer(codex, homedir()),
    folder: homedir(),
    clientVersion: VERSION,
    toolCache: fileToolCache(directory),
    exclusive: createLock(join(directory, "call.lock")),
  });

  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await bridge.close(2_000).catch(() => undefined);
    process.exit(code);
  };
  process.on("SIGINT", () => { void stop(0); });
  process.on("SIGTERM", () => { void stop(0); });

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();
  lines.on("line", line => {
    if (line.trim() === "") return;
    const work = (async () => {
      let message: unknown;
      try { message = JSON.parse(line); } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
        return;
      }
      const response = await handleMcp(bridge, message, VERSION);
      if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`);
    })();
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  });
  lines.on("close", () => {
    void Promise.allSettled([...inFlight]).then(() => stop(0));
  });
}

const command = process.argv[2] ?? "serve";
if (command === "serve") {
  await serve();
} else if (command === "--version" || command === "version") {
  process.stdout.write(`${VERSION}\n`);
} else {
  process.stderr.write("Usage: codex-computer-use-mcp [serve|--version]\n");
  process.exit(2);
}
