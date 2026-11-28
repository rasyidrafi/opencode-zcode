/**
 * Stale signal: aborting the FIRST turn's signal while the SECOND turn is
 * active must produce zero session/stop calls for the second turn.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const stopped: Array<string> = [];
  const host = {
    stopped,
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
    async stop(sessionId: string) {
      stopped.push(sessionId);
    },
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

describe("stale signal while second turn active", () => {
  test("old signal produces no session/stop", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const nativeId = "native-opencode-stale-x";
    // First turn completes.
    const firstSignal = new AbortController();
    const r1 = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "stale-x", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: firstSignal.signal,
      toolChoice: { type: "auto" },
    } as never);
    const reader1 = r1.stream.getReader();
    const drain1 = (async () => {
      while (true) {
        const { done } = await reader1.read();
        if (done) break;
      }
      return true;
    })();
    await new Promise((r) => setTimeout(r, 100));
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    await Promise.race([drain1, new Promise((_, reject) => setTimeout(() => reject(new Error("first turn never finished")), 3_000))]);
    // Second turn starts (active, not yet completed).
    const secondSignal = new AbortController();
    const r2 = await model.doStream({
      ...base,
      prompt: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: [{ type: "text", text: "second" }] },
      ],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "stale-x", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: secondSignal.signal,
      toolChoice: { type: "auto" },
    } as never);
    const reader2 = r2.stream.getReader();
    void reader2.read();
    await new Promise((r) => setTimeout(r, 100));
    const before = host.stopped.length;
    // The OLD first signal fires while the second turn is active.
    firstSignal.abort();
    await new Promise((r) => setTimeout(r, 200));
    expect(host.stopped.length).toBe(before);
    secondSignal.abort();
    await registry.closeAll();
  });
});
