/**
 * Per-session MCP bridge: OpenCode's tools as an MCP server for ZCode.
 *
 * ZCode discovers MCP tools at `session/create` and only via the exact
 * `toolAllowlist` (no wildcards). This server is scoped to one session,
 * bound to 127.0.0.1 on an ephemeral port with an unguessable bearer token,
 * spawns via stdio (`node <bridge-script>`), and forwards every `tools/call`
 * to the session's `HarnessToolBridge`, which parks the call until OpenCode
 * executes it with its own permissions and feeds the result on the next step.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { HarnessToolBridge, ToolDefinition } from "./events.js";
import { ToolBridgeClosedError } from "./adapter.js";
import type { SafeTraceRecord } from "./protocol.js";

export interface ToolBridgeServer {
  readonly url: string;
  readonly token: string;
  readonly observedToolCatalog?: ReadonlyArray<ToolDefinition>;
  close(): Promise<void>;
  bindTraceIdentity?(identity: { nativeSessionId?: string; nativeTurnId?: () => string | undefined; sendCount?: () => number | undefined }): void;
}

export interface ToolBridgeServerOptions {
  nativeSessionId?: string;
  nativeTurnId?: () => string | undefined;
  sendCount?: () => number | undefined;
  onTrace?: (record: SafeTraceRecord) => void;
}

type ObservedBridge = HarnessToolBridge & { onToolsListed?: (tools: ReadonlyArray<ToolDefinition>) => void };

/** The MCP server name this bridge is declared under in `mcpServers`. */
export const BRIDGE_MCP_SERVER_NAME = "opencode";
/** Generic bridge MCP server name for protocol-level use. */
export const BRIDGE_MCP_NAME = "opencode";
/** The script name spawned by ZCode as the MCP subprocess. */
export const BRIDGE_SCRIPT_NAME = "bridge-mcp.cjs";

/** ZCode prefixes MCP tool names with `mcp__<server>__`; the host knows its own tools. */
export function normalizeToolName(name: string, serverName = BRIDGE_MCP_SERVER_NAME): string {
  const prefix = `mcp__${serverName}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** Preserve the JSON-RPC id exactly as sent: string and number are distinct. */
function traceMcpId(value: unknown): string | number | undefined {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON-RPC request ids are strings or finite numbers, never null/boolean/object. */
function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function errorResponse(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** The bridge only accepts reversibly normalized MCP-safe tool names. */
function isValidToolName(rawName: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(normalizeToolName(rawName));
}

/** Full wire name ZCode puts in `toolAllowlist` for an own tool. */
export function wireToolName(name: string, serverName = BRIDGE_MCP_SERVER_NAME): string {
  return `mcp__${serverName}__${name}`;
}

/**
 * Reject catalogs that would be unsafe to offer: unknown shapes, wildcards,
 * and names that collide after prefixing or case folding.
 */
export function validateCatalog(tools: readonly ToolDefinition[], mcpServerName = BRIDGE_MCP_SERVER_NAME): void {
  const prefix = `mcp__${mcpServerName}__`;
  const seen = new Map<string, string>();
  for (const tool of tools) {
    const name = tool.name;
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(`invalid tool name in catalog: ${String(name)}`);
    }
    if (name.includes("*") || name.includes("?") || name.includes("[")) {
      throw new Error(`wildcards are not supported in tool names: ${name}`);
    }
    // Only names that survive MCP upstream normalization reversibly are
    // allowed: MCP tool names are [A-Za-z0-9_-]{1,64}. Anything else (dots,
    // colons, slashes, spaces) can be rewritten by an intermediary and then
    // fail to reverse-map to the original OpenCode tool.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      throw new Error(`tool name is not a safe MCP tool name (A-Za-z0-9_- up to 64 chars): ${name}`);
    }
    if (name.startsWith(prefix) || name.includes(":")) {
      throw new Error(`tool name would collide with MCP naming: ${name}`);
    }
    if (tool.inputSchema === undefined || typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema)) {
      throw new Error(`tool ${name} has no object inputSchema`);
    }
    const folded = name.toLowerCase();
    const prior = seen.get(folded);
    if (prior !== undefined && prior !== name) {
      throw new Error(`tool name collision (case-insensitive): ${prior} vs ${name}`);
    }
    seen.set(folded, name);
  }
}

function readBody(request: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error("MCP request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function handleMessage(
  message: Record<string, unknown>,
  bridge: ObservedBridge,
  trace?: ToolBridgeServerOptions,
): Promise<Record<string, unknown> | null> {
  // A missing id is a notification: never respond, never run method side
  // effects (no catalog emission and no parked tool call).
  if (!Object.prototype.hasOwnProperty.call(message, "id")) return null;
  const id = message.id;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method.length === 0 || !isJsonRpcId(id)) {
    // Invalid requests that carry an invalid id answer with id null, per
    // JSON-RPC; a valid id is echoed verbatim.
    return errorResponse(isJsonRpcId(id) ? id : null, -32600, "Invalid Request");
  }
  const method = message.method;

  if (method === "initialize") {
    if (message.params !== undefined && !isPlainObject(message.params)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const params: Record<string, unknown> = message.params === undefined ? {} : message.params;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: BRIDGE_MCP_SERVER_NAME, version: "0.1.0" },
      },
    };
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "tools/list") {
    if (message.params !== undefined && !isPlainObject(message.params)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const tools = await bridge.listTools();
    const params: Record<string, unknown> = message.params === undefined ? {} : message.params;
    if (params.opencodeReadinessProbe !== true) bridge.onToolsListed?.(tools);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: tools.map((tool) => ({
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          inputSchema: tool.inputSchema,
        })),
      },
    };
  }

  if (method === "tools/call") {
    if (message.params !== undefined && !isPlainObject(message.params)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const params: Record<string, unknown> = message.params === undefined ? {} : message.params;
    const rawName = params.name;
    if (typeof rawName !== "string" || !isValidToolName(rawName)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const args = params.arguments;
    if (args !== undefined && !isPlainObject(args)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const name = normalizeToolName(rawName);
    const input = args ?? {};
    const catalog = await bridge.listTools();
    if (!catalog.some((tool) => tool.name === name)) {
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true },
      };
    }
    // The SDK id comes back paired with this call's parked promise; the MCP
    // JSON-RPC id is tracked separately (and keeps its JSON string/number
    // type). Nothing is inferred from shared bridge state, so concurrent or
    // rejected calls cannot observe one another's id.
    const mcpRequestId = traceMcpId(id);
    const parked = bridge.parkToolCall({
      id: mcpRequestId === undefined ? "" : String(mcpRequestId),
      name,
      input,
    });
    const toolCallId = parked.toolCallId;
    if (toolCallId !== undefined) {
      trace?.onTrace?.({
        zone: "bridge",
        kind: "mcp-request",
        mcpRequestId,
        mcpResponseId: mcpRequestId,
        toolCallId,
        toolName: rawName,
        isError: false,
        nativeSessionId: trace.nativeSessionId,
        nativeTurnId: trace.nativeTurnId?.(),
        sendCount: trace.sendCount?.(),
      });
    }
    try {
      const result = await parked.result;
      if (toolCallId !== undefined) {
        trace?.onTrace?.({
          zone: "bridge",
          kind: "mcp-response",
          mcpRequestId,
          mcpResponseId: mcpRequestId,
          toolCallId,
          toolName: rawName,
          isError: result.isError === true,
          nativeSessionId: trace.nativeSessionId,
          nativeTurnId: trace.nativeTurnId?.(),
          sendCount: trace.sendCount?.(),
        });
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: result.content,
          ...(result.isError === undefined ? {} : { isError: result.isError }),
        },
      };
    } catch (error) {
      if (toolCallId !== undefined) {
        trace?.onTrace?.({
          zone: "bridge",
          kind: "mcp-response",
          mcpRequestId,
          mcpResponseId: mcpRequestId,
          toolCallId,
          toolName: rawName,
          isError: true,
          nativeSessionId: trace.nativeSessionId,
          nativeTurnId: trace.nativeTurnId?.(),
          sendCount: trace.sendCount?.(),
        });
      }
      if (error instanceof ToolBridgeClosedError) {
        return { jsonrpc: "2.0", id, error: { code: -32000, message: error.message } };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        },
      };
    }
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  return errorResponse(id, -32601, "method not found");
}

/**
 * Start a loopback MCP server that forwards to `bridge`.
 *
 * The endpoint is bound to 127.0.0.1 on an ephemeral port and protected by a
 * random bearer token, so it cannot be reached or guessed by another session.
 * ZCode's MCP server entry is spawned as a stdio subprocess, so the tiny
 * `bridge-mcp.cjs` script forwards stdio JSON-RPC to this HTTP server using
 * the session's token.
 */
export async function startToolBridgeServer(bridge: HarnessToolBridge, options: ToolBridgeServerOptions = {}): Promise<ToolBridgeServer> {
  const token = randomBytes(32).toString("hex");
  let observedToolCatalog: ReadonlyArray<ToolDefinition> | undefined;
  const observedBridge: ObservedBridge = {
    listTools: () => bridge.listTools(),
    callTool: (call) => bridge.callTool(call),
    parkToolCall: (call) => bridge.parkToolCall(call),
    onToolsListed: (tools) => {
      observedToolCatalog = [...tools];
      bridge.onToolsListed?.(tools);
    },
  };
  const boundOptions: ToolBridgeServerOptions = { ...options };
  const server = createServer((request, response) => {
    void handleRequest(request, response, observedBridge, token, boundOptions);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    get observedToolCatalog() { return observedToolCatalog; },
    bindTraceIdentity(identity) {
      boundOptions.nativeSessionId = identity.nativeSessionId;
      boundOptions.nativeTurnId = identity.nativeTurnId;
      boundOptions.sendCount = identity.sendCount;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  bridge: ObservedBridge,
  token: string,
  trace?: ToolBridgeServerOptions,
): Promise<void> {
  if (request.method === "GET") {
    response.writeHead(405, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "GET is not supported" }));
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  let body: string;
  try {
    body = await readBody(request);
  } catch (error) {
    response.writeHead(413, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : "bad request" }));
    return;
  }
  let message: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be an object");
    }
    message = parsed as Record<string, unknown>;
  } catch {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "invalid JSON" }));
    return;
  }
  const result = await handleMessage(message, bridge, trace);
  if (result === null) {
    response.writeHead(202);
    response.end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(result));
}
