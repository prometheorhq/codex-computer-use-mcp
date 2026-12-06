// One Computer Use call at a time on this Mac: Codex's Computer Use service answers one client at a time, and
// every MCP client (each Claude Code chat, Cursor, ...) runs its own copy of this server. A lock file makes their
// calls wait for each other.
import { open, readFile, rm, stat } from "node:fs/promises";

/** A lock older than this belongs to a process that died during a call (a call ends after 120 s at most). */
const STALE_MS = 150_000;
const POLL_MS = 250;
/** How long a call waits for the one before it; then it runs anyway rather than fail. */
const WAIT_MS = 130_000;

export function createLock(
  path: string,
  options: Readonly<{ staleMs?: number; pollMs?: number; waitMs?: number; now?: () => number }> = {},
): <T>(work: () => Promise<T>) => Promise<T> {
  const now = options.now ?? (() => Date.now());
  /** held: ours now; busy: another call holds it; unavailable: no lock file possible here, so the call just runs. */
  const take = async (): Promise<"held" | "busy" | "unavailable"> => {
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(`${String(process.pid)} ${new Date(now()).toISOString()}\n`).finally(() => handle.close());
      return "held";
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "unavailable";
      const age = await stat(path).then(info => now() - info.mtimeMs, () => 0);
      if (age > (options.staleMs ?? STALE_MS)) await rm(path, { force: true });
      return "busy";
    }
  };
  return async <T>(work: () => Promise<T>): Promise<T> => {
    const started = now();
    let state = await take();
    while (state === "busy" && now() - started < (options.waitMs ?? WAIT_MS)) {
      await new Promise(resolve => setTimeout(resolve, options.pollMs ?? POLL_MS));
      state = await take();
    }
    const held = state === "held";
    const mine = held ? await readFile(path, "utf8").catch(() => "") : "";
    try { return await work(); } finally {
      // Only our own lock is removed, never one a later process took after ours went stale.
      if (held && (await readFile(path, "utf8").catch(() => "")) === mine) await rm(path, { force: true });
    }
  };
}
