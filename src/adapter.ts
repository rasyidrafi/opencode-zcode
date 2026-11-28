/**
 * Per-session bridge to the harness: parked tool calls that OpenCode
 * executes.
 *
 * Each `tools/call` parks here (a promise keyed by a registry-wide call id);
 * the language model's next step resolves it from OpenCode's tool result.
 * Session close rejects every parked call so the bridge never waits forever.
 */

import type { HarnessToolBridge, HarnessToolResult, ParkedToolCall, ToolDefinition } from "./events.js";

export interface PendingCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  resolve: (result: HarnessToolResult) => void;
  reject: (error: Error) => void;
}

export class ToolBridgeClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolBridgeClosedError";
  }
}

export type ToolCallHandler = (call: { toolCallId: string; toolName: string; input: unknown }) => void;

/**
 * Opaque SDK tool-call id issued to OpenCode. Uniquely generated per
 * session-registry: independent of the MCP JSON-RPC id (the MCP id is
 * tracked separately in trace as `mcpRequestId`). Counter prefix ensures
 * global uniqueness even across reconnects.
 */
export function sdkToolCallId(sequence: number): string {
  return `zcode_tool_${sequence}`;
}

/** The per-session harness bridge (catalog + parked calls). */
export class SessionBridge implements HarnessToolBridge {
  private toolDefs: ToolDefinition[] = [];
  readonly pending = new Map<string, PendingCall>();
  private seq = 0;
  private handler: ToolCallHandler | null = null;
  private admissionError: Error | null = null;
  onToolsListed?: (tools: ReadonlyArray<ToolDefinition>) => void;

  constructor(private readonly nextCallId?: () => string) {}

  setTools(tools: readonly ToolDefinition[]): void {
    this.toolDefs = [...tools];
  }

  listTools(): ReadonlyArray<ToolDefinition> {
    return this.toolDefs;
  }

  /** The handler emits the parked call as an AI SDK tool-call part. */
  setHandler(handler: ToolCallHandler | null): void {
    this.handler = handler;
  }

  /**
   * Park a call and return the SDK-unique id paired with its promise.
   *
   * Allocation is synchronous, so concurrent MCP calls (even with identical
   * MCP ids) each receive their own id. When the call cannot be parked, the
   * returned id is undefined and `result` is already rejected; no id from
   * another call is ever reused.
   */
  parkToolCall(call: { id: string; name: string; input: Record<string, unknown> }): ParkedToolCall {
    if (this.admissionError !== null) {
      return { result: Promise.reject(new ToolBridgeClosedError(this.admissionError.message)) };
    }
    // Allocate a fresh registry-unique SDK id independent of the MCP id.
    // `call.id` carries the MCP request for diagnostics only; it is never
    // used as the SDK identity (duplicate MCP ids across reconnects would
    // otherwise collide).
    const sequence = this.nextCallId ? undefined : ++this.seq;
    const id = this.nextCallId ? this.nextCallId() : sdkToolCallId(sequence as number);
    if (this.pending.has(id)) {
      return { result: Promise.reject(new Error(`duplicate pending tool call id: ${id}`)) };
    }
    const result = new Promise<HarnessToolResult>((resolve, reject) => {
      this.pending.set(id, { id, name: call.name, input: call.input, resolve, reject });
    });
    this.handler?.({ toolCallId: id, toolName: call.name, input: call.input });
    return { toolCallId: id, result };
  }

  /** Park a call and expose only its result (the id is internal to tracing). */
  callTool(call: { id: string; name: string; input: Record<string, unknown> }): Promise<HarnessToolResult> {
    return this.parkToolCall(call).result;
  }

  /** Resolve a parked call from an OpenCode tool result. */
  resolvePending(toolCallId: string, result: HarnessToolResult): boolean {
    const pending = this.pending.get(toolCallId);
    if (!pending) return false;
    this.pending.delete(toolCallId);
    pending.resolve(result);
    return true;
  }

  /** Reject every parked call; used when the session ends or errors. */
  clearPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /** Permanently stop admitting MCP calls before the native session retires. */
  closeAdmission(error: Error): void {
    if (this.admissionError !== null) return;
    this.admissionError = error;
    this.handler = null;
    this.clearPending(error);
  }

  get isAdmissionClosed(): boolean {
    return this.admissionError !== null;
  }

  pendingCount(): number {
    return this.pending.size;
  }
}
