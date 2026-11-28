/**
 * Startup single-flight, pinned-version fail-closed, cancellation before
 * startup/send, and per-turn abort listener scoping.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

describe("startup single-flight + pinned version", () => {
  test("concurrent ensureStarted calls share behavior; wrong version refuses", async () => {
    const host = new ZCodeHost({ appVersion: "99.0.0" } as never);
    let error: unknown;
    try {
      await host.ensureStarted();
    } catch (e) {
      error = e;
    }
    expect(String(error)).toContain("pinned");
    const h2 = new ZCodeHost({ appVersion: "99.0.0" } as never);
    const results = await Promise.allSettled([h2.ensureStarted(), h2.ensureStarted()]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    await host.close();
    await h2.close();
  });

  test("pinned version constant is the probed runtime", () => {
    const host = new ZCodeHost();
    expect(host.pinnedRuntimeVersion).toBe("4.0.0");
  });
});

function fakeHost() {
  const created: Array<{ sessionId: string; tools: readonly ToolDefinition[] }> = [];
  const sent: Array<{ sessionId: string; content: string }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    sent,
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

describe("cancellation before startup/send", () => {
  test("old abort while second turn is active produces no session/stop request", async () => {
    const host = fakeHost();
    const stopped: string[] = [];
    (host as unknown as { stop: (id: string) => Promise<void> }).stop = async (id) => { stopped.push(id); };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const firstSignal = new AbortController();
    const first = await model.doStream({
      ...base, prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }], tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "old-signal-active", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: firstSignal.signal, toolChoice: { type: "auto" },
    } as never);
    const firstReader = first.stream.getReader();
    void firstReader.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.emit("native-opencode-old-signal-active", { type: "turn.terminal", status: "completed" });
    while (!(await firstReader.read()).done) {}
    const second = await model.doStream({
      ...base, prompt: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: [{ type: "text", text: "second" }] },
      ], tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "old-signal-active", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined, toolChoice: { type: "auto" },
    } as never);
    const secondReader = second.stream.getReader();
    void secondReader.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    firstSignal.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toEqual([]);
    host.emit("native-opencode-old-signal-active", { type: "turn.terminal", status: "completed" });
    while (!(await secondReader.read()).done) {}
    await registry.closeAll();
  });

  test("pre-aborted doStream rejects immediately without creating a session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const controller = new AbortController();
    controller.abort();
    let error: unknown;
    try {
      await model.doStream({
        ...base,
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: fnTools,
        headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "pre-abort", "x-opencode-zcode-directory": "/tmp" },
        abortSignal: controller.signal,
        toolChoice: { type: "auto" },
      } as never);
    } catch (e) {
      error = e;
    }
    expect((error as { name?: string })?.name).toBe("AbortError");
    expect(host.created).toHaveLength(0);
    await registry.closeAll();
  });

  test("abort during hanging registry.get settles without hanging startup", async () => {
    let releaseGet: () => void = () => {};
    const host = {
      registerSink() {},
      createSession() {
        return new Promise((resolve) => {
          releaseGet = () => resolve({ nativeSessionId: "n-hang", snapshot: {} });
        });
      },
      async send() {},
      async stop() {},
      async closeSession() {},
      async usage() {
        return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      },
      async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const controller = new AbortController();
    const streamPromise = model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "hang-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: controller.signal,
      toolChoice: { type: "auto" },
    } as never);
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    releaseGet();
    let error: unknown;
    let result: { stream: ReadableStream<unknown> } | null = null;
    try {
      result = await Promise.race([
        streamPromise as Promise<{ stream: ReadableStream<unknown> }>,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("doStream hung on abort during get")), 3_000)),
      ]);
      if (result !== null) {
        const reader = (result.stream as ReadableStream<unknown>).getReader();
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      }
    } catch (e) {
      error = e;
    }
    expect(error instanceof Error && (error as Error).message === "doStream hung on abort during get").toBe(false);
    await registry.closeAll();
  });

  test("abort during stream settles locally without waiting for session/stop", async () => {
    const host = fakeHost();
    (host as unknown as { stop: () => Promise<void> }).stop = () => new Promise(() => {});
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const controller = new AbortController();
    const result = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "abort-local", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: controller.signal,
      toolChoice: { type: "auto" },
    } as never);
    const reader = result.stream.getReader();
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "closed";
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    const outcome = await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("abort waited on stop RPC")), 3_000)),
    ]);
    expect(outcome).toBeDefined();
    await registry.closeAll();
  });
});
