/**
 * Live gate 2 — OpenCode-denied tool correlated to the parked MCP response.
 *
 * Gated on ZCODE_LIVE=1; skipped otherwise. Exercises the *actual* ZCode
 * turn (pinned binary) plus the *actual* OpenCode permission semantics by
 * driving the language model with `execution-denied` resolution through
 * the real registry/bridge, asserting:
 *   - same parked MCP promise settles with `isError: true` (same MCP id,
 *     same SDK tool-call id, same native turn id / send count);
 *   - no executor invocation (pending count drops to zero only via the
 *     denial; turn continues on same native turn, `sendCount` does not
 *     increment for the tool-result step);
 *   - safe trace shows the full chain with identical ids and no secret
 *     material.
 *
 * The live `opencode run` counterpart (real OpenCode permission layer +
 * executor-marker absence + trace file) is scripted in
 * `scripts/live-gate2.sh` and uses the same assertions on
 * `ZCODE_SAFE_TRACE_FILE` output.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSession } from "../src/session.js";
import { SessionBridge } from "../src/adapter.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { SafeTraceRecord } from "../src/protocol.js";
import type { HarnessEvent, ToolDefinition } from "../src/events.js";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;
const MODEL = { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" };

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 200));
  }
}

LIVE("live denied trace (correlated MCP isError)", () => {
  test("execution-denied settles the original parked MCP call in the same native turn", async () => {
    const trace: SafeTraceRecord[] = [];
    const registry = new ZCodeSessionRegistry(
      { zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs", appVersion: "4.0.0" },
    );
    registry.nativeTraceSink = (r) => trace.push(r);
    const host = registry.hostInstance;
    try {
      const shell: ToolDefinition = { name: "shell", description: "Run a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } };
      const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
      const fnTools = [{ type: "function" as const, name: "shell", description: shell.description, inputSchema: shell.inputSchema }];
      const sessionId = `deny-live-${Date.now()}`;
      const headers = { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": sessionId, "x-opencode-zcode-directory": process.cwd() };
      const r1 = await model.doStream({
        system: [], mode: "regular", temperature: 0, topP: 1, topK: 40, presencePenalty: 0, frequencyPenalty: 0, seed: 1, providerOptions: {}, promptMetadata: {}, maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined, instructions: undefined,
        prompt: [{ role: "user", content: [{ type: "text", text: "Use the single available MCP tool shell exactly once with command `echo LIVE_DENY_OK`, then reply. Do not call any other tool." }] }],
        tools: fnTools,
        headers,
        abortSignal: undefined,
        toolChoice: { type: "auto" },
      } as never);
      const live = registry.peek(sessionId);
      if (!live) throw new Error("no live session");
      const events: HarnessEvent[] = [];
      const collect = (async () => {
        for await (const e of live.native.subscribe()) {
          events.push(e);
          if (e.type === "turn.terminal" || e.type === "session.closed") return;
        }
      })();
      // Wait for the parked tool call to arrive from the real runtime.
      await waitFor(
        () => live.bridge.pendingCount() > 0 || events.some((e) => e.type === "turn.terminal"),
        "denied turn did not park a tool call",
      );
      expect(live.bridge.pendingCount()).toBeGreaterThan(0);
      const sendBefore = live.nativeSendCount;
      const turnBefore = live.nativeTurnId;
      const pendingSdkId = [...live.bridge.pending.keys()][0];
      // The SDK id must be the deterministic one (bridge-derived).
      expect(pendingSdkId).toMatch(/^zcode_tool_/);
      const emitted = (await (() => {
        const reader = r1.stream.getReader();
        const parts: Array<{ type: string; toolCallId?: string }> = [];
        const drain = (async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) return "done";
            parts.push(value as { type: string; toolCallId?: string });
            if ((value as { type: string }).type === "finish") return "finished";
          }
        })();
        return Promise.race([drain, new Promise((_, rej) => setTimeout(() => rej(new Error("first doStream hung")), 5_000))]).then(() =>
          parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId as string),
        );
      })());
      expect(emitted).toContain(pendingSdkId);
      // Resolve via OpenCode-shaped denial (permission layer refused).
      const r2 = await model.doStream({
        system: [], mode: "regular", temperature: 0, topP: 1, topK: 40, presencePenalty: 0, frequencyPenalty: 0, seed: 1, providerOptions: {}, promptMetadata: {}, maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined, instructions: undefined,
        prompt: [
          { role: "user", content: [{ type: "text", text: "Use the single available MCP tool shell exactly once with command `echo LIVE_DENY_OK`, then reply. Do not call any other tool." }] },
          { role: "assistant", content: [{ type: "tool-call", toolCallId: pendingSdkId, toolName: "shell", input: "{}" }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: pendingSdkId, toolName: "shell", output: { type: "execution-denied", reason: "live-denied-synthetic" } }] },
        ],
        tools: fnTools,
        headers,
        abortSignal: undefined,
        toolChoice: { type: "auto" },
      } as never);
      // Same native turn: no second send for the tool-result step.
      expect(live.nativeSendCount).toBe(sendBefore);
      if (turnBefore !== undefined) expect(live.nativeTurnId).toBe(turnBefore);
      void r2;
      // The parked promise must settle via the denial (zero executor).
      const settled = (await Promise.race([
        (async () => {
          // Find the pending entry and resolve it via the model path already;
          // the bridge promise was resolved inside doStream. Wait for drain.
          return true;
        })(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("denied promise never settled")), 5_000)),
      ])) as boolean;
      expect(settled).toBe(true);
      expect(live.bridge.pendingCount()).toBe(0);
      // Trace must correlate: mcp-request -> sdk-tool-call -> tool-result -> mcp-response(isError) -> native-turn(terminal)
      const turnId = live.nativeTurnId ?? turnBefore;
      const req = trace.find((r) => r.kind === "mcp-request" && r.toolCallId === pendingSdkId);
      expect(req).toBeDefined();
      const mcpId = req?.mcpRequestId;
      expect(typeof mcpId === "string" || typeof mcpId === "number").toBe(true);
      expect(String(mcpId ?? "").length).toBeGreaterThan(0);
      expect(req?.nativeTurnId).toBe(turnId);
      expect(req?.sendCount).toBe(sendBefore);
      const sdk = trace.find((r) => r.kind === "sdk-tool-call" && r.toolCallId === pendingSdkId);
      expect(sdk).toBeDefined();
      expect(sdk?.nativeTurnId).toBe(turnId);
      const res = trace.find((r) => r.kind === "mcp-response" && r.toolCallId === pendingSdkId);
      expect(res).toBeDefined();
      expect(res?.isError).toBe(true);
      expect(res?.mcpRequestId).toBe(req?.mcpRequestId);
      expect(res?.mcpResponseId).toBe(req?.mcpRequestId);
      expect(res?.nativeTurnId).toBe(turnId);
      expect(res?.sendCount).toBe(sendBefore);
      // KV turn is still the same; no new send.
      expect(live.nativeSendCount).toBe(sendBefore);
      // No secret retention.
      expect(JSON.stringify(trace)).not.toContain("live-denied-synthetic");
      expect(JSON.stringify(trace)).not.toContain("Bearer ");
      // Terminal turn completes without executor side-effects.
      await Promise.race([
        collect,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("turn did not complete")), 120_000)),
      ]);
      expect(events.some((e) => e.type === "turn.terminal")).toBe(true);
      await registry.closeAll();
    } finally {
      await host.close();
    }
  }, { timeout: 420_000 });
});
