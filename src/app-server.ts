// `codex app-server` over stdio: one JSON-RPC message per line.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

export interface CodexRpcPeer {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  /** Server-to-client requests (approvals, elicitations); the handler's value is the response. */
  onRequest(handler: (method: string, params: unknown) => unknown): void;
  /** Resolves when the process ended. */
  readonly closed: Promise<void>;
  close(): void;
}

export class CodexAppServerError extends Error {
  readonly detail: unknown;
  constructor(detail: unknown) {
    const message = typeof detail === "object" && detail !== null && typeof (detail as { message?: unknown }).message === "string"
      ? (detail as { message: string }).message
      : "Codex app-server returned an error";
    super(message);
    this.name = "CodexAppServerError";
    this.detail = detail;
  }
}

/** Codex CLIs bundled with the desktop apps first (they are kept current with the app), then `codex` on PATH. */
const BUNDLED_CODEX = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
];

export function findCodex(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  const configured = env["CODEX_COMPUTER_USE_CODEX_PATH"];
  if (configured !== undefined && configured !== "") return configured;
  return BUNDLED_CODEX.find(path => exists(path)) ?? "codex";
}

/** Only what Codex needs from the parent environment: no other provider's keys reach it. */
const PASSED_VARIABLES = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "CODEX_HOME"] as const;

export function childEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of PASSED_VARIABLES) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(parent)) {
    if (name.startsWith("LC_") && value !== undefined) env[name] = value;
  }
  env["HOME"] ??= homedir();
  return env;
}

function exited(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise(resolve => {
    if (child.exitCode !== null) { resolve(); return; }
    child.once("close", () => resolve());
    // "close" normally follows a start failure too; this keeps a waiter from hanging if it does not.
    child.once("error", () => { setTimeout(resolve, 1_000).unref(); });
  });
}

export function spawnCodexAppServer(binary: string, folder: string): CodexRpcPeer {
  const child = spawn(binary, ["app-server"], { cwd: folder, env: childEnvironment(process.env), stdio: ["pipe", "pipe", "pipe"] });
  let startFailure: string | undefined;
  child.on("error", (error: NodeJS.ErrnoException) => { startFailure = `Codex could not start (${error.code ?? "error"}): ${binary}`; });
  child.stdin.on("error", () => undefined);
  child.stderr.resume();

  let sequence = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let onRequest: (method: string, params: unknown) => unknown = () => null;
  const write = (message: Record<string, unknown>): void => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = message["id"];
    const method = message["method"];
    if (typeof method === "string" && (typeof id === "number" || typeof id === "string")) {
      void Promise.resolve()
        .then(() => onRequest(method, message["params"]))
        .then(result => { write({ id, result }); }, () => { write({ id, error: { code: -32603, message: "Request failed" } }); });
    } else if (typeof id === "number") {
      const waiter = pending.get(id);
      pending.delete(id);
      if (message["error"] !== undefined) waiter?.reject(new CodexAppServerError(message["error"]));
      else waiter?.resolve(message["result"]);
    }
  });

  const closed = exited(child).then(() => {
    for (const waiter of pending.values()) waiter.reject(new Error(startFailure ?? "Codex app-server closed"));
    pending.clear();
  });

  return {
    request(method, params) {
      sequence += 1;
      const id = sequence;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      });
    },
    notify(method, params) { write(params === undefined ? { method } : { method, params }); },
    onRequest(handler) { onRequest = handler; },
    closed,
    close() {
      child.stdin.end();
      if (child.exitCode !== null) return;
      child.kill("SIGINT");
      setTimeout(() => { if (child.exitCode === null) child.kill("SIGTERM"); }, 3_000).unref();
    },
  };
}
