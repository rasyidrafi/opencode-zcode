/**
 * Cancellation, abort-while-parked, transport death, second turn, and
 * catalog-change recreation.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const created: Array<{ sessionId: string; tools: readonly ToolDefinition[] }> = [];
  const sent: Array<{ sessionId: string; content: string }> = [];
  const stopped: Array<string> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    sent,
    stopped,
    closeSessionCalls: 0,
    sinkKeys() {
      return [...sinks.keys()];
    },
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
    async stop(sessionId: string) {
      stopped.push(sessionId);
    },
    async closeSession() {
      host.closeSessionCalls += 1;
    },
    async usage() {
      return { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
    async close() {},
  };
  return host;
}

describe("lifecycle regressions", () => {
  test("abort while parked parks nothing and rejects the call", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("park-1", "/tmp", undefined, undefined, tools);
    const parked = live.bridge.callTool({ id: "x", name: "read", input: {} });
    // Mark the turn active (as doStream does) then interrupt mid-park.
    live.setActiveTurn(true);
    await live.interrupt();
    expect(host.stopped).toEqual(["native-opencode-park-1"]);
    let error: unknown;
    try {
      await parked;
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Turn interrupted");
    expect(host.stopped.length).toBe(1);
    expect(live.bridge.pendingCount()).toBe(0);
    await registry.closeAll();
  });

  test("second turn is pumped (subscription persists)", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("two-1", "/tmp", undefined, undefined, tools);
    const nativeId = "native-opencode-two-1";
    const observed: string[] = [];
    const pump = (async () => {
      for await (const event of live.native.subscribe()) {
        observed.push(event.type);
        if (observed.filter((t) => t === "turn.terminal").length === 2) return;
      }
    })();
    host.emit(nativeId, { type: "message.delta", messageId: "m1", text: "one" });
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    host.emit(nativeId, { type: "message.delta", messageId: "m2", text: "two" });
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    await Promise.race([pump, new Promise((_, reject) => setTimeout(() => reject(new Error("second turn never arrived")), 2_000))]);
    expect(observed).toEqual(["message.delta", "turn.terminal", "message.delta", "turn.terminal"]);
    await registry.closeAll();
  });

  test("exact catalog change recreates the session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const first = await registry.get("cat-1", "/tmp", undefined, undefined, tools);
    const nextTools: ToolDefinition[] = [
      { name: "read", inputSchema: { type: "object" } },
      { name: "write", inputSchema: { type: "object" } },
    ];
    const second = await registry.get("cat-1", "/tmp", undefined, undefined, nextTools);
    expect(second).not.toBe(first);
    expect(host.created).toHaveLength(2);
    expect(host.closeSessionCalls).toBe(1);
    await registry.closeAll();
  });

  test("same catalog keeps the session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const first = await registry.get("cat-2", "/tmp", undefined, undefined, tools);
    const second = await registry.get("cat-2", "/tmp", undefined, undefined, tools);
    expect(second).toBe(first);
    expect(host.created).toHaveLength(1);
    await registry.closeAll();
  });

  test("startup/death: transport death wakes pumps and stops sessions", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("death-1", "/tmp", undefined, undefined, tools);
    const nativeId = "native-opencode-death-1";
    const seen: string[] = [];
    const pump = (async () => {
      for await (const event of live.native.subscribe()) {
        seen.push(event.type);
        if (event.type === "session.closed") return;
      }
    })();
    // Simulate host transport death routing session.closed through the sink.
    const sink = (host as unknown as { emit: (id: string, e: HarnessEvent) => void }).emit(nativeId, { type: "session.closed" });
    void sink;
    await Promise.race([pump, new Promise((_, reject) => setTimeout(() => reject(new Error("pump hung on death")), 2_000))]);
    expect(seen).toContain("session.closed");
    expect(live.native.info.status).toBe("stopped");
    await registry.closeAll();
  });

  test("toolChoice required and image attachments fail closed in doStream", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const base = {
      instructions: undefined,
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
      abortSignal: undefined,
      system: [],
    };
    // Forced choice
    let choiceError: unknown;
    try {
      await model.doStream({
        ...base,
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: fnTools,
        headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "choice-x", "x-opencode-zcode-directory": "/tmp" },
        toolChoice: { type: "required" },
      } as never);
    } catch (e) {
      choiceError = e;
    }
    expect(String(choiceError)).toContain("toolChoice");
    // Image content is a real prompt path that must fail closed today.
    let imageError: unknown;
    try {
      const result = await model.doStream({
        ...base,
        prompt: [{ role: "user", content: [{ type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "image/png" }] }],
        tools: fnTools,
        headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "choice-img", "x-opencode-zcode-directory": "/tmp" },
        toolChoice: { type: "auto" },
      } as never);
      // The error may surface when the stream is read rather than at call time.
      const reader = result.stream.getReader();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch (e) {
        imageError = e;
      }
    } catch (e) {
      imageError = e;
    }
    expect(String(imageError)).toContain("image");
    await registry.closeAll();
  });
});

describe("concurrent inflight catalog freeze", () => {
  test("concurrent creation with same catalog shares one session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const [a, b] = await Promise.all([
      registry.get("fly-1", "/tmp", undefined, undefined, tools),
      registry.get("fly-1", "/tmp", undefined, undefined, tools),
    ]);
    expect(a).toBe(b);
    expect(host.created).toHaveLength(1);
    await registry.closeAll();
  });

  test("concurrent creation with different catalog does not share", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const p1 = registry.get("fly-2", "/tmp", undefined, undefined, tools);
    const p2 = registry.get("fly-2", "/tmp", undefined, undefined, [
      { name: "write", inputSchema: { type: "object" } },
    ]);
    const [a, b] = await Promise.all([p1, p2]);
    // Second caller must get a session whose frozen catalog matches its own
    // request, not the first caller's.
    expect(b.frozenCatalogSnapshot().map((t) => t.name)).toEqual(["write"]);
    expect(host.created.length).toBeGreaterThan(0);
    await registry.closeAll();
  });
});
