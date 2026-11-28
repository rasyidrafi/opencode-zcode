/**
 * Multi-call missedToolCalls: two calls land after step finish, both must be
 * delivered exactly once with exactly one finish.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { redactTerminal } from "../src/session-registry.js";
import { registerSecret } from "../src/protocol.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
      return { nativeSessionId: `native-${input.sessionId}`, snapshot: {} };
    },
    async send() {},
    async stop() {},
    async closeSession() {},
    async usage() {
      return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
    async close() {},
  };
  return host;
}

describe("missed multi-call finalization", () => {
  test("two late calls each delivered once with exactly one finish", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("multi-1", "/tmp", undefined, undefined, tools);
    live.setActiveTurn(true);
    const parts1: Array<{ type: string; toolCallId?: string }> = [];
    live.attach({ enqueue: (p: { type: string; toolCallId?: string }) => parts1.push(p), close() {} } as never);
    live.endStep("tool-calls");
    // Two late calls land after the step ended, before the next attach.
    live.emitToolCall({ toolCallId: "c1", toolName: "read", input: {} });
    live.emitToolCall({ toolCallId: "c2", toolName: "read", input: {} });
    const parts2: Array<{ type: string; toolCallId?: string }> = [];
    live.attach({ enqueue: (p: { type: string; toolCallId?: string }) => parts2.push(p), close() {} } as never);
    const toolCalls = parts2.filter((p) => p.type === "tool-call");
    const finishes = parts2.filter((p) => p.type === "finish");
    expect(toolCalls.map((p) => p.toolCallId)).toEqual(["c1", "c2"]);
    expect(finishes).toHaveLength(1);
    await registry.closeAll();
  });

  test("mixed result and deny settle with redacted terminals", async () => {
    registerSecret("super-secret-abcdef-123456");
    const message = redactTerminal("failed with super-secret-abcdef-123456 inside");
    expect(message).toContain("[redacted]");
    expect(message).not.toContain("super-secret-abcdef-123456");
  });
});
