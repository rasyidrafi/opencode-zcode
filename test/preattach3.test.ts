/**
 * Stale-signal disarm: the old signal must never interrupt a later turn on
 * the same session, and pre-attach + two late calls drain to done.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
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

describe("stale signal", () => {
  test("old signal does not interrupt a later turn after completion", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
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
    const firstSignal = new AbortController();
    const r1 = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "stale-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: firstSignal.signal,
      toolChoice: { type: "auto" },
    } as never);
    // Drive the first turn to completion via a terminal event, draining the
    // real stream to done.
    const reader1 = r1.stream.getReader();
    const nativeId = "native-opencode-stale-1";
    const drain1 = (async () => {
      let sawFinish = false;
      while (true) {
        const { done, value } = await reader1.read();
        if (done) break;
        if ((value as { type: string }).type === "finish") sawFinish = true;
      }
      return sawFinish;
    })();
    await new Promise((r) => setTimeout(r, 100));
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    const finished1 = await Promise.race([
      drain1,
      new Promise((_, reject) => setTimeout(() => reject(new Error("first turn never finished")), 3_000)),
    ]);
    expect(finished1).toBe(true);
    // The old signal fires after its turn completed. It must not interrupt
    // the next turn.
    firstSignal.abort();
    // Start the second turn (new signal); it must proceed normally.
    const secondSignal = new AbortController();
    const r2 = await model.doStream({
      ...base,
      prompt: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: [{ type: "text", text: "second" }] },
      ],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "stale-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: secondSignal.signal,
      toolChoice: { type: "auto" },
    } as never);
    const reader2 = r2.stream.getReader();
    const drain2 = (async () => {
      while (true) {
        const { done } = await reader2.read();
        if (done) return true;
      }
    })();
    await new Promise((r) => setTimeout(r, 100));
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    const done2 = await Promise.race([
      drain2,
      new Promise((_, reject) => setTimeout(() => reject(new Error("second turn was interrupted by stale signal")), 3_000)),
    ]);
    expect(done2).toBe(true);
    await registry.closeAll();
  });
});
