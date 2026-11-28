/**
 * Acquisition lease identity: a late abort must dispose only the exact
 * instance the raced operation created, never a shared cached session.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const closed: string[] = [];
  const host = {
    closed,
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
    async closeSession(sessionId: string) {
      closed.push(sessionId);
    },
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

describe("acquisition lease identity", () => {
  test("two cold waiters share ownership; aborting one keeps the other session", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    const closed: string[] = [];
    const host = {
      createSession: async ({ sessionId }: { sessionId: string }) => {
        await gate;
        return { nativeSessionId: `native-${sessionId}`, snapshot: {} };
      },
      registerSink() {},
      async send() {},
      async stop() {},
      async closeSession(id: string) { closed.push(id); },
      async usage() { return undefined; },
      async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const first = registry.getLeased("cold-race", "/tmp", undefined, undefined, tools);
    const second = registry.getLeased("cold-race", "/tmp", undefined, undefined, tools);
    await new Promise((resolve) => setTimeout(resolve, 10));
    unblock();
    const [a, b] = await Promise.all([first, second]);
    expect(a.live).toBe(b.live);
    expect(a.createdHere).toBe(true);
    expect(b.createdHere).toBe(false);
    await registry.releaseLeased(a.lease, true);
    expect(registry.peek("cold-race")).toBe(a.live);
    expect(closed).toHaveLength(0);
    await registry.releaseLeased(b.lease, false);
    expect(registry.peek("cold-race")).toBe(a.live);
    await registry.closeAll();
  });

  test("only the exact last abandoned creator closes a session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const first = await registry.getLeased("abandoned-owner", "/tmp", undefined, undefined, tools);
    const second = await registry.getLeased("abandoned-owner", "/tmp", undefined, undefined, tools);
    await registry.releaseLeased(first.lease, true);
    await registry.releaseLeased(second.lease, true);
    expect(registry.peek("abandoned-owner")).toBeUndefined();
    expect(host.closed).toEqual(["native-opencode-abandoned-owner"]);
    await registry.closeAll();
  });

  test("closeAll rejects acquisitions waiting on a same-session lock and drains it", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    const host = {
      async createSession({ sessionId }: { sessionId: string }) {
        await gate;
        return { nativeSessionId: `native-${sessionId}`, snapshot: {} };
      },
      registerSink() {},
      async send() {}, async stop() {}, async closeSession() {}, async usage() { return undefined; }, async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const first = registry.get("shutdown-race", "/tmp", undefined, undefined, tools);
    const waiting = registry.get("shutdown-race", "/tmp", undefined, undefined, tools);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const shutdown = registry.closeAll();
    unblock();
    const [firstResult, waitingResult] = await Promise.allSettled([first, waiting]);
    await shutdown;
    expect(firstResult.status).toBe("fulfilled");
    expect(waitingResult.status).toBe("rejected");
    expect(registry.peek("shutdown-race")).toBeUndefined();
  });

  test("late acquire disposing its own created instance does not close a shared cached session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    // Pre-seed the cache with a shared session.
    const shared = await registry.get("shared-1", "/tmp", undefined, undefined, tools);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    // Force the abort to fire synchronously inside the race window.
    const controller = new AbortController();
    const p = model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "shared-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: controller.signal,
      toolChoice: { type: "auto" },
    } as never);
    controller.abort();
    let error: unknown;
    try {
      await p;
    } catch (e) {
      error = e;
    }
    expect((error as { name?: string })?.name).toBe("AbortError");
    // The shared cached session must NOT have been closed: the abort path
    // disposes only the exact instance the operation created, which for a
    // cache hit is the registry's own — this path never closes it.
    expect(host.closed).not.toContain("native-opencode-shared-1");
    expect(registry.peek("shared-1")).toBe(shared);
    await registry.closeAll();
  });

  test("shutdown get is rejected and turn ownership is reserved before lock release", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("lease-1", "/tmp", undefined, undefined, tools);
    live.reserveTurn();
    expect(live.hasActiveTurn).toBe(true);
    // Replacement while reserved must be rejected.
    let replacementError: unknown;
    try {
      await registry.get("lease-1", "/tmp", undefined, undefined, [
        { name: "write", inputSchema: { type: "object" } },
      ]);
    } catch (e) {
      replacementError = e;
    }
    expect(String(replacementError)).toContain("active turn");
    await registry.closeAll();
    // After shutdown, fresh gets are rejected.
    let shutdownError: unknown;
    try {
      await registry.get("lease-2", "/tmp", undefined, undefined, tools);
    } catch (e) {
      shutdownError = e;
    }
    expect(String(shutdownError)).toContain("shutting down");
  });

  test("turn claim is atomic with acquisition and prevents concurrent claimers", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const tokenA = {};
    const tokenB = {};
    const lease = await registry.getLeased("turn-race", "/tmp", undefined, undefined, tools, false, tokenA);
    await expect(registry.claimTurnFor("turn-race", lease.live, tokenB)).rejects.toThrow("turn already owned");
    expect(lease.live.ownsTurn).toBe(true);
    await registry.releaseLeased(lease.lease, false);
    lease.live.releaseTurnFor(tokenA);
    await registry.closeAll();
  });
});
