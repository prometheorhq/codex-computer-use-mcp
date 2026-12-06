// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0): initialize, ping, tools/list, tools/call.
import type { ComputerUseBridge } from "./bridge.ts";

export const SERVER_NAME = "codex-computer-use";
/** MCP versions this server speaks; it answers in the client's version when it knows it. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message.slice(0, 300) : fallback;
}

/** One MCP message → its response, or undefined for a notification. */
export async function handleMcp(bridge: ComputerUseBridge, raw: unknown, version: string): Promise<Json | undefined> {
  if (!isObject(raw) || raw["jsonrpc"] !== "2.0" || typeof raw["method"] !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  const id = raw["id"];
  if (id === undefined) return undefined;
  if (typeof id !== "string" && typeof id !== "number") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const envelope = { jsonrpc: "2.0", id };
  const method = raw["method"];
  const params = raw["params"];

  if (method === "initialize") {
    const asked = isObject(params) && typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : undefined;
    const protocolVersion = asked !== undefined && (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
    return { ...envelope, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version } } };
  }
  if (method === "ping") return { ...envelope, result: {} };
  if (method === "tools/list") {
    try { return { ...envelope, result: { tools: await bridge.list() } }; }
    catch (error: unknown) { return { ...envelope, error: { code: -32603, message: failure(error, "Codex could not start") } }; }
  }
  if (method !== "tools/call") return { ...envelope, error: { code: -32601, message: "Method not found" } };
  if (!isObject(params) || typeof params["name"] !== "string") return { ...envelope, error: { code: -32602, message: "Invalid params" } };
  try { return { ...envelope, result: await bridge.call(params["name"], params["arguments"]) }; }
  catch (error: unknown) { return { ...envelope, error: { code: -32603, message: failure(error, "The tool failed") } }; }
}
