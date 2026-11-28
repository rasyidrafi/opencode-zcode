/**
 * Transport death must terminate the active model stream and reject parked
 * requests, destroying session resources.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const created: Array<{ sessionId: string; tools: readonly ToolDefinition[] }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    deathCount: 0,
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

describe("transport death", () => {
  test("active model stream terminates and parked call rejects on session.closed", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const result = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "death-stream", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      system: [],
      mode: "regular",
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
      toolChoice: { type: "auto" },
      instructions: undefined,
    } as never);
    const reader = result.stream.getReader();
    const nativeId = "native-opencode-death-stream";
    let parked: Promise<unknown> | null = null;
    // Park a call so death must reject it.
    const live = registry.peek("death-stream");
    expect(live).toBeDefined();
    parked = live!.bridge.callTool({ id: "park-1", name: "read", input: {} });
    expect(live!.bridge.pendingCount()).toBe(1);
    // Transport dies: session.closed through the sink.
    host.emit(nativeId, { type: "session.closed" });
    // Parked call must reject.
    let parkError: unknown;
    try {
      await parked;
    } catch (e) {
      parkError = e;
    }
    expect(parkError).toBeInstanceOf(Error);
    // Stream must terminate (not hang).
    const read = (async () => {
      const parts: string[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) return { done: true as const, parts };
        parts.push((value as { type: string }).type);
        if ((value as { type: string }).type === "finish") return { done: false as const, parts };
      }
    })();
    const outcome = await Promise.race([read, new Promise((_, reject) => setTimeout(() => reject(new Error("stream hung after death")), 3_000))]);
    expect(outcome).toBeDefined();
    // Session dropped from registry.
    expect(registry.peek("death-stream")).toBeUndefined();
    await registry.closeAll();
  });
});
