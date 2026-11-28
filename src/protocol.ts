/**
 * ZCode app-server JSON-RPC protocol client.
 *
 * The bundled ZCode app-server speaks newline-delimited JSON-RPC over stdio
 * (`zcode.cjs app-server --stdio`). Requests carry a numeric `id`; the server
 * sends `session/event` notifications and server-initiated requests
 * (`session/requestRuntimePreferences`,
 * `interaction/requestProviderRuntimeHeaders`) with string ids (`server-<n>`).
 * This module owns that transport and exposes typed requests plus the two
 * server callbacks, with fail-closed defaults for every unknown action.
 */

export const RUNTIME_PREFERENCES_RESULT = Object.freeze({
  nativeSearchEnhancementsEnabled: false,
  memoryEnabled: false,
  toolSearchMode: "off",
  agentAlwaysBackgroundEnabled: false,
});

export interface ProviderRuntimeHeadersResult {
  headersApplied: boolean;
  requestAuth: { apiKey: string };
}

/** Opt-in diagnostic record. Only opaque identifiers and booleans cross this boundary. */
export interface SafeTraceRecord {
  zone: "transport" | "registry" | "language-model" | "bridge";
  kind: string;
  /** Original MCP JSON-RPC id, preserving its JSON string/number type. */
  mcpRequestId?: string | number;
  /** Original MCP JSON-RPC id of the response, preserving its JSON type. */
  mcpResponseId?: string | number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  nativeSessionId?: string;
  nativeTurnId?: string;
  sendCount?: number;
  turnBoundary?: "send" | "result" | "terminal";
}

/**
 * Safe trace contract (no prompts, arguments, results, tokens, or headers).
 *
 * For a parked tool call the trace emits, in order, records that share the
 * same `toolCallId` (the opaque SDK id issued to OpenCode):
 *
 * - `bridge` / `mcp-request` — the original MCP `tools/call` arrived:
 *   `mcpRequestId` = original MCP JSON-RPC id, `toolName` = original wire
 *   name, `isError` = false.
 * - `registry` / `sdk-tool-call` — the parked call was emitted as an SDK
 *   `tool-call` part (see `emitToolCall`).
 * - `language-model` / `tool-result-boundary` — the continuation resolved it
 *   from an SDK tool result (`turnBoundary: "result"`; `turnBoundary`
 *   omitted when there was nothing to resolve).
 * - `bridge` / `mcp-response` — the original MCP request was answered:
 *   `mcpRequestId` = `mcpResponseId` = original MCP JSON-RPC id,
 *   `isError` = result's error flag (true for an OpenCode denial).
 * - `registry` / `native-turn` — the native turn reached a terminal state
 *   (`turnBoundary: "terminal"`), with its `nativeTurnId`.
 *
 * All records for one parked call share `nativeSessionId`, `nativeTurnId`,
 * and `sendCount`. An `execution-denied` resolution therefore appears as
 * `mcp-response` with `isError: true` on the SAME `mcpRequestId` as the
 * original `mcp-request`, under a `toolCallId` identical to the SDK
 * tool-call id, inside the same native turn — without ever logging the
 * denial reason or the tool arguments.
 */

export interface CallbackHandlers {
  onRuntimePreferences?: () => Record<string, unknown>;
  onProviderRuntimeHeaders?: (params: Record<string, unknown>) => ProviderRuntimeHeadersResult | Promise<ProviderRuntimeHeadersResult>;
  onPermissionRequested?: (
    params: Record<string, unknown>,
  ) => Promise<{ decision: string; reason?: string }>;
  onUnknownCallback?: (method: string, params: Record<string, unknown>) => void;
  onEvent?: (method: string, params: Record<string, unknown>) => void;
}

export type JsonRpcError = { code: number; message: string; data?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactError(error: Error): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactText(message));
}

/**
 * Central redaction for anything leaving the protocol layer (logs/errors).
 * Callers register exact secret values (JWT, bridge tokens); pattern rules
 * cover the rest. This is the single scrubbing boundary that RPC wiring,
 * stderr passthrough, and terminal-event errors all go through.
 */
const exactSecrets = new Set<string>();

export function registerSecret(value: string): void {
  if (value.length >= 8) exactSecrets.add(value);
}

export function redactText(text: string): string {
  let out = text;
  for (const secret of exactSecrets) {
    out = out.split(secret).join("[redacted]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redacted]");
  out = out.replace(/("(?:apiKey|token|secret|password)"\s*:\s*")([^"]+)"/gi, '$1[redacted]"');
  out = out.replace(/((?:apiKey|token|secret|password))(["'\s]*[:=]["'\s]*)([^"'\s,}\]]+)/gi, "$1$2[redacted]");
  return out;
}

/**
 * Minimal NDJSON JSON-RPC client over a readable/writable pair.
 *
 * `Transport` is injected so tests can drive a fake protocol peer without
 * spawning the real app-server.
 */
export interface JsonRpcTransport {
  writeLine(line: string): void;
  onLine(handler: (line: string) => void): void;
  onClose(handler: () => void): void;
}

export class JsonRpcClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | undefined }
  >();

  constructor(
    private readonly transport: JsonRpcTransport,
    private readonly handlers: CallbackHandlers = {},
    private readonly requestTimeoutMs = 30_000,
  ) {
    transport.onLine((line) => this.handleLine(line));
  }

  request<T>(method: string, params: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(id)) reject(new Error(`timed out waiting for ${method}`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.transport.writeLine(JSON.stringify({ id, method, params }));
    });
  }

  /** Fail every pending request (process exit or shutdown). */
  failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  pendingCount(): number {
    return this.pending.size;
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed)) return;
      message = parsed;
    } catch {
      return;
    }
    const hasMethod = typeof message.method === "string";
    const id = message.id;
    if (hasMethod && id !== undefined) {
      this.handleServerRequest(String(message.method), id, isRecord(message.params) ? message.params : {});
      return;
    }
    if (hasMethod) {
      const method = String(message.method);
      if (method.startsWith("startup/")) return;
      this.handlers.onEvent?.(method, isRecord(message.params) ? message.params : {});
      return;
    }
    if (typeof id === "number" && this.pending.has(id)) {
      const entry = this.pending.get(id)!;
      this.pending.delete(id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (message.error !== undefined && isRecord(message.error)) {
        const err = message.error as JsonRpcError;
        // RPC error text is a redaction boundary too: exact secrets and
        // labelled credential patterns never survive it.
        entry.reject(new Error(`zcode ${String(err.code)}: ${redactError(new Error(typeof err.message === "string" ? err.message : "request failed")).message}`));
        return;
      }
      entry.resolve(message.result);
    }
  }

  private handleServerRequest(method: string, id: unknown, params: Record<string, unknown>): void {
    const reply = (payload: Record<string, unknown>) => {
      this.transport.writeLine(JSON.stringify({ id, result: payload }));
    };
    const replyError = (code: number, message: string) => {
      this.transport.writeLine(JSON.stringify({ id, error: { code, message } }));
    };
    void (async () => {
      try {
        switch (method) {
          case "session/requestRuntimePreferences":
            reply(this.handlers.onRuntimePreferences?.() ?? RUNTIME_PREFERENCES_RESULT);
            return;
          case "interaction/requestProviderRuntimeHeaders": {
            const result = await this.handlers.onProviderRuntimeHeaders?.(params);
            if (result === undefined) {
              replyError(-32603, "provider runtime headers are not configured");
              return;
            }
            reply({
              headersApplied: result.headersApplied,
              requestAuth: { apiKey: result.requestAuth.apiKey },
            } as Record<string, unknown>);
            return;
          }
          case "interaction/requestPermission": {
            if (this.handlers.onPermissionRequested === undefined) {
              reply({ decision: "deny", reason: "No permission handler configured; denied." });
              return;
            }
            const decision = await this.handlers.onPermissionRequested(params);
            reply(decision);
            return;
          }
          default:
            this.handlers.onUnknownCallback?.(method, params);
            replyError(-32601, "unhandled callback: " + method);
            return;
        }
      } catch (error) {
        replyError(-32603, redactError(error instanceof Error ? error : new Error(String(error))).message);
      }
    })();
  }
}

/** Build the exact tool allowlist for a bridge: every own tool, with no wildcard. */
export function buildToolAllowlist(toolNames: readonly string[], mcpServerName: string): string[] {
  const prefix = `mcp__${mcpServerName}__`;
  const seen = new Set<string>();
  const allowlist: string[] = [];
  for (const name of toolNames) {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(`invalid tool name in catalog: ${String(name)}`);
    }
    if (name.includes("*") || name.includes("?") || name.includes("[")) {
      throw new Error(`wildcards are not supported in tool allowlist entries: ${name}`);
    }
    const full = prefix + name;
    if (seen.has(full)) continue;
    seen.add(full);
    allowlist.push(full);
  }
  return allowlist;
}

/** Validate that OpenCode tool names cannot collide after MCP prefixing. */
export function validateToolNames(toolNames: readonly string[], mcpServerName: string): void {
  const prefix = `mcp__${mcpServerName}__`;
  const seen = new Map<string, string>();
  for (const name of toolNames) {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(`invalid tool name: ${String(name)}`);
    }
    if (name.startsWith(prefix) || name.includes("*")) {
      throw new Error(`tool name would collide with MCP naming or wildcard: ${name}`);
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      throw new Error(`tool name is not a safe MCP tool name (A-Za-z0-9_- up to 64 chars): ${name}`);
    }
    const folded = name.toLowerCase();
    const prior = seen.get(folded);
    if (prior !== undefined && prior !== name) {
      throw new Error(`tool name collision (case-insensitive): ${prior} vs ${name}`);
    }
    seen.set(folded, name);
  }
}
