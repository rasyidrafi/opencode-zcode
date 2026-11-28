/**
 * Pre-ACK through doStream with a second doStream continuation: both real
 * tool results are sent to the SAME native turn, and the second stream
 * completes (no second send).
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

describe("pre-ACK with continuation", () => {
  test("both results sent via second doStream to the original turn; no second send", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const nativeId = "native-opencode-preack2-1";
    const r1 = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "use read twice" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "preack2-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    const live = registry.peek("preack2-1");
    if (live === undefined) throw new Error("no live session");
    live.setActiveTurn(true);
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
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(2);
    // Capture the two emitted ids.
    const emitted = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId as string);
    const sendsBefore = host.sent.length;
    // Second doStream: continuation with both tool results.
    const r2 = await model.doStream({
      ...base,
      prompt: [
        { role: "user", content: [{ type: "text", text: "use read twice" }] },
        { role: "assistant", content: [
          { type: "tool-call", toolCallId: emitted[0], toolName: "read", input: "{}" },
          { type: "tool-call", toolCallId: emitted[1], toolName: "read", input: "{}" },
        ] },
        { role: "tool", content: [
          { type: "tool-result", toolCallId: emitted[0], toolName: "read", output: { type: "text", value: "result-one" } },
          { type: "tool-result", toolCallId: emitted[1], toolName: "read", output: { type: "text", value: "result-two" } },
        ] },
      ],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "preack2-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    // The original native turn receives both results; no second send.
    expect(host.sent.length).toBe(sendsBefore);
    // Original parked promises settle with their paired results.
    const [v1, v2] = await Promise.all([
      Promise.race([p1, new Promise((_, reject) => setTimeout(() => reject(new Error("p1 hung")), 3_000))]),
      Promise.race([p2, new Promise((_, reject) => setTimeout(() => reject(new Error("p2 hung")), 3_000))]),
    ]);
    expect((v1 as { content: Array<{ text: string }> }).content[0].text).toContain("result-one");
    expect((v2 as { content: Array<{ text: string }> }).content[0].text).toContain("result-two");
    // Drain the continuation stream to terminal.
    const reader2 = r2.stream.getReader();
    const drain2 = (async () => {
      while (true) {
        const { done } = await reader2.read();
        if (done) return "done";
      }
    })();
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    await Promise.race([drain2, new Promise((_, reject) => setTimeout(() => reject(new Error("continuation hung")), 3_000))]);
    await registry.closeAll();
  });
});
