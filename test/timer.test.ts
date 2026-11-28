/**
 * Deterministic regression for the delayed-parallel-call timer stranding the
 * next step: a park timer must never end the following step.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

function fakeHost() {
  const created: Array<{ sessionId: string; tools: readonly ToolDefinition[] }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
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

describe("park timer ownership", () => {
  test("delayed call after step finish cannot end the next step", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const live = await registry.get("timer-1", "/tmp", undefined, undefined, tools);
    const nativeId = "native-opencode-timer-1";

    // Step 1: attach a controller, then a late parallel call parks the step.
    const parts1: string[] = [];
    const controller1 = {
      enqueue(part: { type: string }) {
        parts1.push(part.type);
        // close() marks it done; the session still delivers to it.
      },
      close() {},
    };
    live.setActiveTurn(true);
    live.attach(controller1 as never);
    live.emitToolCall({ toolCallId: "c1", toolName: "read", input: {} });
    // End step 1 before the 50ms park timer fires (parallel call boundary).
    live.endStep("tool-calls");
    // The stale park timer fires after the step already ended. It must be a
    // no-op for step 1, and must not end step 2 when it attaches next.

    // The stale timer's window was 50ms after schedulePark. Step 1 ended
    // immediately, so its timer is still pending at attach time.
    const parts2: string[] = [];
    const controller2 = {
      enqueue(part: { type: string }) {
        parts2.push(part.type);
      },
      close() {},
    };
    live.attach(controller2 as never);
    // Wait past the original 50ms timer window.
    await new Promise((r) => setTimeout(r, 120));
    // Step 2 is still open (it would have a finish part if stranded).
    expect(parts2).not.toContain("finish");
    // Now end step 2 via terminal; it must be the one that finishes.
    host.emit(nativeId, { type: "turn.terminal", status: "completed" });
    await new Promise((r) => setTimeout(r, 50));
    expect(parts2).toContain("finish");
    await registry.closeAll();
  });
});
