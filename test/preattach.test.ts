/**
 * Pre-attach parked call: MCP call that lands before the consumer attaches
 * must still finish and close the stream (read to done).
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

describe("pre-attach tool call", () => {
  test("parked call before attach finishes and reaches reader done", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("pre-1", "/tmp", undefined, undefined, tools);
    // A tool call parks before the next step attaches.
    live.emitToolCall({ toolCallId: "pre-c1", toolName: "read", input: {} });
    await new Promise((r) => setTimeout(r, 80));
    // A real ReadableStream consumer over LiveSession.attach.
    const collected: Array<{ type: string; toolCallId?: string }> = [];
    let closed = false;
    const stream = new ReadableStream({
      start(controller: ReadableStreamDefaultController<{ type: string; toolCallId?: string }>) {
        live.attach(controller as never);
      },
      cancel() {},
    });
    const reader = stream.getReader();
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "done";
        collected.push(value as { type: string; toolCallId?: string });
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    const outcome = await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reader never finished")), 3_000)),
    ]);
    const toolCalls = collected.filter((p) => p.type === "tool-call");
    expect(toolCalls.map((p) => p.toolCallId)).toEqual(["pre-c1"]);
    expect(outcome).toBe("finished");
    expect(live.hasActiveTurn).toBe(false);
    await registry.closeAll();
  });
});
