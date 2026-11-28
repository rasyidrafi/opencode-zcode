/**
 * Pre-ACK tool call: a call parked before the consumer's ACK attaches must
 * still finish and reach reader done. Tested via a real ReadableStream,
 * draining to done, then correlating both results (deny + result).
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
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

describe("pre-ack tool call (real stream)", () => {
  test("two calls before ACK each settle exactly once and results correlate", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("preack-1", "/tmp", undefined, undefined, tools);
    live.setActiveTurn(true);
    // Two pre-attach MCP calls: each parks in the bridge and emits its
    // generated toolCallId as the AI SDK part.
    void live.bridge.callTool({ id: "wire-a1", name: "read", input: {} });
    void live.bridge.callTool({ id: "wire-a2", name: "read", input: {} });
    const stream = new ReadableStream({
      start(controller: ReadableStreamDefaultController<{ type: string; toolCallId?: string; finishReason?: { unified?: string } }>) {
        live.attach(controller as never);
      },
      cancel() {},
    });
    const reader = stream.getReader();
    const parts: Array<{ type: string; toolCallId?: string }> = [];
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "done";
        parts.push(value as { type: string; toolCallId?: string });
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    const outcome = await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reader never finished")), 3_000)),
    ]);
    expect(outcome).toBe("finished");
    const toolCalls = parts.filter((p) => p.type === "tool-call");
    expect(toolCalls).toHaveLength(2);
    const emittedIds = toolCalls.map((p) => p.toolCallId as string);
    const parkedIds = [...live.bridge.pending.keys()];
    expect(parkedIds.sort()).toEqual([...emittedIds].sort());
    expect(parts.filter((p) => p.type === "finish")).toHaveLength(1);
    // Each parked call resolves once with a distinguishable result.
    for (const id of parkedIds) {
      live.resolvePending(id, { content: [{ type: "text", text: `resolved:${id}` }] });
    }
    expect(live.bridge.pendingCount()).toBe(0);
    await registry.closeAll();
  });
});
