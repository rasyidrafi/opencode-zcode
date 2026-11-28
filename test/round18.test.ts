import { describe, expect, test } from "bun:test";
import { ZCodeLanguageModel } from "../src/language-model.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { startToolBridgeServer } from "../src/bridge.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];
const functionTools = tools.map((tool) => ({
  type: "function" as const,
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
}));
const base = {
  system: [], mode: "regular" as const, temperature: 0, topP: 1, topK: 40,
  presencePenalty: 0, frequencyPenalty: 0, seed: 1, providerOptions: {}, promptMetadata: {},
  maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined,
  instructions: undefined, toolChoice: { type: "auto" },
};

function request(model: ZCodeLanguageModel, sessionId: string, text: string, abortSignal?: AbortSignal) {
  return model.doStream({
    ...base,
    prompt: [{ role: "user", content: [{ type: "text", text }] }],
    tools: functionTools,
    headers: {
      "x-opencode-zcode-kind": "primary",
      "x-opencode-session-id": sessionId,
      "x-opencode-zcode-directory": "/tmp",
    },
    abortSignal,
  } as never);
}

async function drain(reader: ReadableStreamDefaultReader<unknown>) {
  while (!(await reader.read()).done) {}
}

describe("round 18 lease and interrupt regressions", () => {
  test("late reseed acquisition after abort releases its lease and reservation", async () => {
    let allowSecondCreate!: () => void;
    let secondCreateEntered!: () => void;
    const secondCreateGate = new Promise<void>((resolve) => (allowSecondCreate = resolve));
    const secondEntered = new Promise<void>((resolve) => (secondCreateEntered = resolve));
    const sinks = new Map<string, { handleEvent(event: HarnessEvent): void }>();
    let createCount = 0;
    const closed: string[] = [];
    const sent: string[] = [];
    const host = {
      async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
        createCount += 1;
        const ordinal = createCount;
        if (ordinal === 2) {
          secondCreateEntered();
          await secondCreateGate;
        }
        return { nativeSessionId: `${input.sessionId}-native-${ordinal}`, snapshot: {} };
      },
      registerSink(id: string, sink: { handleEvent(event: HarnessEvent): void }) { sinks.set(id, sink); },
      async send(id: string) { sent.push(id); },
      async stop() {},
      async closeSession(id: string) { closed.push(id); sinks.delete(id); },
      async usage() { return undefined; },
      async close() {},
      terminal(id: string) { sinks.get(id)?.handleEvent({ type: "turn.terminal", turnId: `turn-${id}`, status: "completed" }); },
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const first = await request(model, "reseed-abort", "first prompt");
    const firstReader = first.stream.getReader();
    const firstDrain = drain(firstReader);
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.terminal("opencode-reseed-abort-native-1");
    await firstDrain;

    const controller = new AbortController();
    const secondPromise = request(model, "reseed-abort", "changed prompt", controller.signal);
    await secondEntered;
    controller.abort();
    await expect(secondPromise).rejects.toMatchObject({ name: "AbortError" });
    allowSecondCreate();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(registry.leaseCountForTest("reseed-abort")).toBe(0);
    expect(registry.peek("reseed-abort")).toBeUndefined();
    expect(closed).toContain("opencode-reseed-abort-native-2");

    const retry = await request(model, "reseed-abort", "retry prompt");
    expect(createCount).toBe(3);
    const retryReader = retry.stream.getReader();
    const retryDrain = drain(retryReader);
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.terminal("opencode-reseed-abort-native-3");
    await retryDrain;
    expect(sent).toHaveLength(2);
    await registry.closeAll();
  });

  test("interruption keeps session reserved until stop confirms and retires it", async () => {
    let confirmStop!: () => void;
    let stopEntered!: () => void;
    const stopGate = new Promise<void>((resolve) => (confirmStop = resolve));
    const stopCalled = new Promise<void>((resolve) => (stopEntered = resolve));
    const sinks = new Map<string, { handleEvent(event: HarnessEvent): void }>();
    const sent: string[] = [];
    const created: string[] = [];
    const host = {
      async createSession(input: { sessionId: string }) {
        const id = `${input.sessionId}-native-${created.length + 1}`;
        created.push(id);
        return { nativeSessionId: id, snapshot: {} };
      },
      registerSink(id: string, sink: { handleEvent(event: HarnessEvent): void }) { sinks.set(id, sink); },
      async send(id: string) { sent.push(id); },
      async stop() { stopEntered(); await stopGate; },
      async closeSession(id: string) { sinks.delete(id); },
      async usage() { return undefined; },
      async close() {},
      emit(id: string, event: HarnessEvent) { sinks.get(id)?.handleEvent(event); },
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const oldAbort = new AbortController();
    const first = await request(model, "interrupt-race", "old turn", oldAbort.signal);
    const live = registry.peek("interrupt-race");
    expect(live).toBeDefined();
    const reader = first.stream.getReader();
    await reader.read();
    const oldId = "opencode-interrupt-race-native-1";
    host.emit(oldId, { type: "turn.started", turnId: "old-native-turn" });

    oldAbort.abort();
    await stopCalled;
    const ended = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("cancelled stream did not settle")), 500)),
    ]);
    expect(ended.value?.type).toBe("finish");
    await expect(live!.bridge.callTool({ id: "late-mcp", name: "read", input: {} })).rejects.toThrow("Turn interrupted");
    expect(live!.bridge.pendingCount()).toBe(0);
    host.emit(oldId, { type: "turn.terminal", turnId: "old-native-turn", status: "completed" });
    await expect(request(model, "interrupt-race", "must wait")).rejects.toThrow(/interrupt.*confirmation/);
    expect(sent).toHaveLength(1);

    confirmStop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(registry.peek("interrupt-race")).toBeUndefined();
    const next = await request(model, "interrupt-race", "new native turn");
    expect(created).toHaveLength(2);
    const nextReader = next.stream.getReader();
    void nextReader.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.emit("opencode-interrupt-race-native-2", { type: "turn.started", turnId: "new-native-turn" });
    host.emit("opencode-interrupt-race-native-2", { type: "turn.terminal", turnId: "new-native-turn", status: "completed" });
    await drain(nextReader);
    await registry.closeAll();
  });

  test("MCP admission closes synchronously while stop is still deferred", async () => {
    let confirmStop!: () => void;
    let stopEntered!: () => void;
    const gate = new Promise<void>((resolve) => (confirmStop = resolve));
    const entered = new Promise<void>((resolve) => (stopEntered = resolve));
    const host = {
      async createSession(input: { sessionId: string }) { return { nativeSessionId: `native-${input.sessionId}`, snapshot: {} }; },
      registerSink() {},
      async send() {},
      async stop() { stopEntered(); await gate; },
      async closeSession() {},
      async usage() { return undefined; },
      async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("mcp-close-admission", "/tmp", undefined, undefined, tools);
    let emitted = 0;
    live.bridge.setHandler(() => { emitted += 1; });
    const server = await startToolBridgeServer(live.bridge);
    try {
      live.setActiveTurn(true);
      live.attach({ enqueue() {}, close() {} } as never);
      const pending = live.bridge.callTool({ id: "parked-before-abort", name: "read", input: {} });
      const pendingRejected = pending.then(() => "resolved", (error: Error) => error.message);
      expect(live.bridge.pendingCount()).toBe(1);
      expect(emitted).toBe(1);
      const interrupt = live.interrupt();
      await entered;
      expect(await pendingRejected).toBe("Turn interrupted");
      const before = emitted;
      const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read", arguments: {} } }),
      });
      const body = await response.json() as { error?: { code: number; message: string } };
      expect(body.error?.code).toBe(-32000);
      expect(body.error?.message).toBe("Turn interrupted");
      expect(live.bridge.pendingCount()).toBe(0);
      expect(emitted).toBe(before);
      confirmStop();
      await interrupt;
      await registry.closeAll();
    } finally {
      confirmStop();
      await server.close();
    }
  });

});
