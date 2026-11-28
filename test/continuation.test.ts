/**
 * Pre-ACK with a real second doStream continuation: both real tool results
 * are sent to the original native turn, and the first stream drains EOF.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const sent: Array<{ sessionId: string; content: string }> = [];
  const host = {
    sent,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
      return { nativeSessionId: `native-${input.sessionId}`, snapshot: {} };
    },
    async send(sessionId: string, content: string) {
      sent.push({ sessionId, content });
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

const base = {
  system: [],
  mode: "regular" as const,
  temperature: 0,
  topP: 1,
  topK: 40,
  presencePenalty: 0,
  frequencyPenalty: 0,
  seed: 1,
  providerOptions: {},
  promptMetadata: {},
  maxOutputTokens: undefined,
  stopSequences: undefined,
  titleGeneration: undefined,
  instructions: undefined,
};

describe("continuation via doStream", () => {
  test("pre-ACK two calls emit tool-calls, EOF, then results reach the same turn", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const r1 = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "use read" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "cont-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    const live = registry.peek("cont-1");
    if (live === undefined) throw new Error("no live session");
    // Park two real MCP calls before the consumer ACKs the stream (turn is
    // active because the first send ran).
    const p1 = live.bridge.callTool({ id: "w1", name: "read", input: {} });
    const p2 = live.bridge.callTool({ id: "w2", name: "read", input: {} });
    const reader = r1.stream.getReader();
    const parts: Array<{ type: string; toolCallId?: string; finishReason?: { unified?: string } }> = [];
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "done";
        parts.push(value as { type: string; toolCallId?: string; finishReason?: { unified?: string } });
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    const outcome = await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reader never finished")), 3_000)),
    ]);
    expect(outcome).toBe("finished");
    expect(parts.filter((p) => p.type === "finish")).toHaveLength(1);
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("tool-calls");
    const emitted = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId as string);
    expect(emitted).toHaveLength(2);
    const sendsBefore = host.sent.length;
    // Second doStream with BOTH correlated tool results.
    const r2 = await model.doStream({
      ...base,
      prompt: [
        { role: "user", content: [{ type: "text", text: "use read" }] },
        { role: "assistant", content: emitted.map((id) => ({ type: "tool-call", toolCallId: id, toolName: "read", input: "{}" })) },
        { role: "tool", content: emitted.map((id, i) => ({ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: `cont-${i}` } })) },
      ],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "cont-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    // No second native send (the original turn continues).
    expect(host.sent.length).toBe(sendsBefore);
    const [v1, v2] = await Promise.all([
      Promise.race([p1, new Promise((_, reject) => setTimeout(() => reject(new Error("p1 hung")), 3_000))]),
      Promise.race([p2, new Promise((_, reject) => setTimeout(() => reject(new Error("p2 hung")), 3_000))]),
    ]);
    const texts = [(v1 as { content: Array<{ text: string }> }).content[0].text, (v2 as { content: Array<{ text: string }> }).content[0].text];
    expect(texts.sort()).toEqual(["cont-0", "cont-1"]);
    // Drain the continuation to done.
    const reader2 = r2.stream.getReader();
    const drain2 = (async () => {
      while (true) {
        const { done } = await reader2.read();
        if (done) return true;
      }
    })();
    host.emit("native-opencode-cont-1", { type: "turn.terminal", status: "completed" });
    await Promise.race([drain2, new Promise((_, reject) => setTimeout(() => reject(new Error("continuation hung")), 3_000))]);
    await registry.closeAll();
  });
});
