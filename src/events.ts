/**
 * Normalized harness events: the adapter translates the ZCode session/event
 * stream into these so the registry and language model stay protocol-agnostic.
 */

export interface HarnessToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface HarnessToolResult {
  readonly content: ReadonlyArray<{ type: "text"; text: string }>;
  readonly isError?: boolean;
}

/**
 * A parked tool call and the SDK-unique id allocated for exactly this call.
 * The id is paired with the promise at allocation time, so a caller can never
 * read another concurrent (or previously rejected) call's id.
 */
export interface ParkedToolCall {
  /** SDK-unique id of the parked call; undefined when nothing was parked. */
  readonly toolCallId?: string;
  /** Settles when OpenCode resolves this call; rejects when it was not parked. */
  readonly result: Promise<HarnessToolResult>;
}

export interface HarnessToolBridge {
  listTools(): Promise<ReadonlyArray<ToolDefinition>> | ReadonlyArray<ToolDefinition>;
  callTool(call: { id: string; name: string; input: Record<string, unknown> }): Promise<HarnessToolResult>;
  /** Must not throw; return a rejected `result` when the call is not parked. */
  parkToolCall(call: { id: string; name: string; input: Record<string, unknown> }): ParkedToolCall;
  onToolsListed?(tools: ReadonlyArray<ToolDefinition>): void;
  onToolsListed?(tools: ReadonlyArray<ToolDefinition>): void;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export type HarnessEvent =
  | { type: "message.started"; messageId: string; role: string }
  | { type: "message.delta"; messageId: string; text?: string; reasoning?: string }
  | { type: "message.completed"; messageId: string; role: string; text: string }
  | { type: "turn.started"; turnId?: string }
  | { type: "model.catalog"; toolCount: number }
  | { type: "turn.terminal"; turnId?: string; status: "completed" | "failed"; failure?: { message: string }; tokenUsage?: Record<string, unknown> }
  | { type: "tool.scheduled"; call: HarnessToolCall }
  | { type: "tool.started"; callId: string; name: string }
  | { type: "tool.progress"; callId: string }
  | { type: "tool.failed"; callId: string; message: string }
  | { type: "permission.requested"; requestId: string; toolCallId: string; toolName: string; reason: string; riskLevel: string; input: unknown }
  | { type: "session.closed" }
  | { type: "session.error"; message: string };
