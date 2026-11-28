/**
 * Pre-ACK tool calls through doStream: both bridge calls emit tool-call
 * parts, finish is tool-calls, reader drains to done, and both real tool
 * results are sent on the continuation to the original native turn.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  let inputToolBridge: unknown = null;
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const sent: string[] = [];
  const calls: Promise<unknown>[] = [];
  const host = {
    sent,
    calls,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
      inputToolBridge = input.toolBridge;
      return { nativeSessionId: `native-${input.sessionId}`, snapshot: {} };
    },
    async send(sessionId: string, content: string) {
      sent.push(`${sessionId}:${content}`);
      // The two pre-ACK calls are made INSIDE the fake send, before any ACK
      // reaches the consumer — mirroring the app-server invoking the bridge
      // while the turn is starting.
      const bridge = inputToolBridge as {
        callTool(call: { id: string; name: string; input: Record<string, unknown> }): Promise<unknown>;
      } | null;
      if (bridge !== null) {
        calls.push(bridge.callTool({ id: "pre-w1", name: "read", input: { q: "one" } }));
        calls.push(bridge.callTool({ id: "pre-w2", name: "read", input: { q: "two" } }));
      }
    },
    async stop() {},
    async closeSession() {},
    async usage() {
      return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
    async close() {},
  };
  return host;
}

describe("pre-ACK via doStream", () => {
  test("two calls before send ACK emit, drain EOF, then correlate results on continuation", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const nativeId = "native-opencode-preack-1";
    const r1 = await model.doStream({
      system: [], mode: "regular", temperature: 0, topP: 1, topK: 40, presencePenalty: 0, frequencyPenalty: 0, seed: 1,
      providerOptions: {}, promptMetadata: {}, maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined, instructions: undefined,
      prompt: [{ role: "user", content: [{ type: "text", text: "use read twice" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "preack-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    const live = registry.peek("preack-1");
    if (live === undefined) throw new Error("no live session");
    // The host's send synchronously triggered both bridge calls before it
    // acknowledged the send request, before the model stream is read.
    const reader = r1.stream.getReader();
    const parts: Array<{ type: string; toolCallId?: string; input?: string; finishReason?: { unified?: string } }> = [];
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "done";
        parts.push(value as { type: string; toolCallId?: string; input?: string; finishReason?: { unified?: string } });
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    const outcome = await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reader never finished")), 3_000)),
    ]);
    expect(outcome).toBe("finished");
    const finishes = parts.filter((p) => p.type === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0].finishReason?.unified).toBe("tool-calls");
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(2);
    expect((await reader.read()).done).toBe(true);
    const emitted = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId as string);
    expect([...live.bridge.pending.keys()].sort()).toEqual([...emitted].sort());
    const beforeContinuationSendCount = host.sent.length;
    const r2 = await model.doStream({
      system: [], mode: "regular", temperature: 0, topP: 1, topK: 40, presencePenalty: 0, frequencyPenalty: 0, seed: 1,
      providerOptions: {}, promptMetadata: {}, maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined, instructions: undefined,
      prompt: [
        { role: "user", content: [{ type: "text", text: "use read twice" }] },
        { role: "assistant", content: parts.filter((p) => p.type === "tool-call").map((call) => ({ type: "tool-call", toolCallId: call.toolCallId as string, toolName: "read", input: call.input as string })) },
        { role: "tool", content: parts.filter((p) => p.type === "tool-call").map((call) => ({ type: "tool-result", toolCallId: call.toolCallId as string, toolName: "read", output: { type: "text", value: `result-${JSON.parse(call.input as string).q}` } })) },
      ],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "preack-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    expect(host.sent).toHaveLength(beforeContinuationSendCount);
    const results = await Promise.all(host.calls) as Array<{ content: Array<{ text: string }> }>;
    expect(results.map((result) => result.content[0].text)).toEqual(["result-one", "result-two"]);
    expect(live.bridge.pendingCount()).toBe(0);
    const reader2 = r2.stream.getReader();
    const drain2 = (async () => {
      while (true) {
        const next = await reader2.read();
        if (next.done) return;
      }
    })();
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    await Promise.race([drain2, new Promise((_, reject) => setTimeout(() => reject(new Error("continuation did not finish")), 3_000))]);
    await registry.closeAll();
  });
});
