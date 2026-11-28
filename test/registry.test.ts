/**
 * Registry lifecycle over a fake host: inflight sharing, tool-def scoping,
 * close semantics, and reseeding guards.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

/** A fake host that records every native-session creation. */
function fakeHost() {
  const created: Array<{ sessionId: string; workspace: unknown; model: unknown; tools: unknown }> = [];
  const sent: Array<{ sessionId: string; content: string }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    sent,
    failNextCreate: false as boolean,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: {
      sessionId: string;
      workspace: unknown;
      model: unknown;
      toolBridge: HarnessToolBridge;
      tools: readonly ToolDefinition[];
    }) {
      if (host.failNextCreate) {
        host.failNextCreate = false;
        throw new Error("create failed");
      }
      created.push({ sessionId: input.sessionId, workspace: input.workspace, model: input.model, tools: input.tools });
      return { nativeSessionId: input.sessionId, snapshot: {} };
    },
    async send(sessionId: string, content: string) {
      sent.push({ sessionId, content });
    },
    async stop() {},
    async closeSession() {},
    async usage() {
      return { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
    async close() {},
  };
  return host;
}

LIVE("registry lifecycle with fake host", () => {
  test("concurrent get() calls share one native session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const [a, b] = await Promise.all([registry.get("s1", "/tmp", undefined, "GLM-5.3-Flash", tools), registry.get("s1", "/tmp", undefined, "GLM-5.3-Flash", tools)]);
    expect(a).toBe(b);
    expect(host.created).toHaveLength(1);
    expect(host.created[0].sessionId).toBe("opencode-s1");
    await registry.closeAll();
  });

  test("failed creation does not cache a session", async () => {
    const host = fakeHost();
    host.failNextCreate = true;
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    await expect(registry.get("s2", "/tmp", undefined, undefined, tools)).rejects.toThrow("create failed");
    expect(registry.peek("s2")).toBeUndefined();
    const live = await registry.get("s2", "/tmp", undefined, undefined, tools);
    expect(host.created).toHaveLength(1);
    expect(live.isFresh).toBe(true);
    await registry.closeAll();
  });

  test("tool catalog is scoped per live session", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("s3", "/tmp", undefined, undefined, tools);
    live.bridge.setTools([{ name: "write", inputSchema: { type: "object" } }]);
    expect(live.bridge.listTools().map((t) => t.name)).toEqual(["write"]);
    await registry.closeAll();
  });

  test("full-seed reseeding requires a user turn is enforced by caller", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("s4", "/tmp", "fork-source", undefined, tools);
    expect(live.takeFullSeed()).toBe(true);
    expect(live.takeFullSeed()).toBe(false);
    await registry.closeAll();
  });

  test("close rejects parked calls", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("s5", "/tmp", undefined, undefined, tools);
    const parked = live.bridge.callTool({ id: "x", name: "read", input: {} });
    await live.close();
    let parkedError: unknown;
    try {
      await parked;
    } catch (error) {
      parkedError = error;
    }
    expect(parkedError).toBeInstanceOf(Error);
    expect((parkedError as Error).message).toBe("Session closed");
    expect(registry.peek("s5")).toBe(live);
    await registry.close("s5");
    expect(registry.peek("s5")).toBeUndefined();
    await registry.closeAll();
  });
});
