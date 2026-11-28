/**
 * Delayed/pre-attach parked call: a call landing after step finish must
 * deliver tool-calls in the next step.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const created: Array<{ sessionId: string; tools: readonly ToolDefinition[] }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
      created.push({ sessionId: input.sessionId, tools: input.tools });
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

describe("late tool call", () => {
  test("late call after step finish delivered as tool-calls in the next step", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("late-1", "/tmp", undefined, undefined, tools);
    live.setActiveTurn(true);
    const parts1: string[] = [];
    live.attach({ enqueue: (p: { type: string }) => parts1.push(p.type), close() {} } as never);
    // End step 1.
    live.endStep("tool-calls");
    expect(parts1).toContain("finish");
    // Late call arrives after the step ended (parallel boundary).
    live.emitToolCall({ toolCallId: "late-c1", toolName: "read", input: {} });
    // Next step must deliver it.
    const parts2: Array<{ type: string; toolCallId?: string }> = [];
    let closed = false;
    const controller2 = { enqueue: (p: { type: string; toolCallId?: string }) => parts2.push(p), close() { closed = true; } };
    live.attach(controller2 as never);
    const toolCalls = parts2.filter((p) => p.type === "tool-call");
    expect(toolCalls.map((p) => p.toolCallId)).toEqual(["late-c1"]);
    const finishes = parts2.filter((p) => p.type === "finish");
    expect(finishes).toHaveLength(1);
    expect(closed).toBe(true);
    await registry.closeAll();
  });
});
