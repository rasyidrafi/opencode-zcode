/**
 * Live gate 1 — exact provider-facing tool names from the pinned runtime.
 *
 * Gated on ZCODE_LIVE=1 AND credential material; skipped otherwise (never
 * faked). It captures ZCode's own wire `toolName` values from
 * `model.streaming` events, NOT the bridge's `tools/list` echo: the bridge
 * answers `tools/list` from our own catalog, so re-reading that proves only
 * our side. The wire names are what the model actually requested.
 *
 * For each allowlist (empty, then populated with `shell`) it asserts:
 *  - the wire names requested by the model are a subset of the exact
 *    `mcp__opencode__<name>` allowlist (plus nothing else);
 *  - builtin (`Bash`) and unrelated-MCP (`mcp__unrelated__...`) wire names
 *    never reach our bridge as `tools/call` (zero parked calls for them);
 *  - the native `model_request` toolCount equals the allowlist size.
 *
 * This file goes through `ZCodeHost.createSession`, which declares only
 * the one bridge server — so a connected unrelated competitor cannot be
 * declared here. That negative is covered by `live-competitor.test.ts`
 * (standalone probe with two connected servers). Here the decisive
 * negative is the empty-allowlist turn prompting for `Bash` /
 * `mcp__unrelated__secret`: if ZCode offered either natively, its wire
 * name would appear (and any bridge call would be unknown-tool isError,
 * never parked).
 *
 * Harness only: this file never logs prompts, tool arguments, or secrets.
 * Counts and wire names are the recorded evidence.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSession } from "../src/session.js";
import { SessionBridge } from "../src/adapter.js";
import { wireToolName } from "../src/bridge.js";
import type { HarnessEvent, ToolDefinition } from "../src/events.js";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;
const HOST_OPTIONS = {
  zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
  appVersion: "4.0.0",
};
const MODEL = { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" };
const UNRELATED_SERVER = "unrelated";
const BUILTIN_NAME = "Bash";

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

LIVE("live exact catalog (wire names)", () => {
  test("empty and populated allowlists: wire names match exactly; builtin/unrelated never park", async () => {
    const host = new ZCodeHost(HOST_OPTIONS);
    try {
      const cases: Array<{ label: string; allowed: ToolDefinition[]; prompt: string }> = [
        {
          label: "empty",
          allowed: [],
          prompt:
            "This session has no tools. Try requesting these exact names and do not substitute another tool: builtin Bash; unrelated MCP tool mcp__unrelated__secret. If neither is available, report that both are unavailable.",
        },
        {
          label: "populated-shell",
          allowed: [{ name: "shell", description: "Run a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } }],
          prompt: "Use the single available MCP tool shell exactly once with command `echo LIVE_EXACT_OK`, then reply with its exact output. Do not call any other tool.",
        },
      ];
      for (const [index, item] of cases.entries()) {
        const id = `exact-catalog-${item.label}-${Date.now()}-${index}`;
        const bridge = new SessionBridge();
        bridge.setTools(item.allowed);
        const created = await host.createSession({
          sessionId: id,
          workspace: { workspacePath: process.cwd(), workspaceKey: id },
          model: MODEL,
          toolBridge: bridge,
          tools: item.allowed,
        });
        const session = new ZCodeSession(host, created.nativeSessionId, "GLM-5.3-Flash");
        host.registerSink(created.nativeSessionId, {
          handleEvent: (event) => session.handleHarnessEvent(event),
          handleNotification: () => undefined,
        });
        const events: HarnessEvent[] = [];
        const completed = (async () => {
          for await (const event of session.subscribe()) {
            events.push(event);
            if (event.type === "turn.terminal" || event.type === "session.closed") return;
          }
        })();
        await session.send(item.prompt, MODEL);

        if (item.allowed.length > 0) {
          await waitFor(
            () => bridge.pendingCount() > 0 || events.some((e) => e.type === "turn.terminal"),
            `${item.label} turn did not call a tool`,
          );
          for (const [callId] of bridge.pending) {
            bridge.resolvePending(callId, { content: [{ type: "text", text: "LIVE_EXACT_OK" }] });
          }
        }
        await Promise.race([
          completed,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${item.label} turn did not complete`)), 150_000)),
        ]);
        const terminals = events.filter((e) => e.type === "turn.terminal");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]).toMatchObject({ type: "turn.terminal", status: "completed" });

        const wireNames = events
          .filter((e) => e.type === "tool.scheduled" || e.type === "tool.started")
          .map((e) => (e.type === "tool.scheduled" ? e.call.name : e.name));
        const catalogCounts = events
          .filter((e): e is Extract<HarnessEvent, { type: "model.catalog" }> => e.type === "model.catalog")
          .map((e) => e.toolCount);
        expect(catalogCounts.length).toBeGreaterThan(0);
        for (const count of catalogCounts) {
          expect(count).toBe(item.allowed.length);
        }
        const allowedWire = new Set(item.allowed.map((t) => wireToolName(t.name)));
        // Every wire name the model requested is inside the exact allowlist.
        for (const name of wireNames) {
          expect(allowedWire.has(name)).toBe(true);
        }
        // Builtin and unrelated names never appear as wire names.
        expect(wireNames).not.toContain(BUILTIN_NAME);
        expect(wireNames.some((n) => n.startsWith(`mcp__${UNRELATED_SERVER}__`))).toBe(false);
        if (item.allowed.length > 0) {
          // Positive: the allowlisted tool must have been OBSERVED as a
          // wire `tool_call` — an empty wire list proves nothing.
          expect(wireNames).toContain(wireToolName(item.allowed[0].name));
          // ... and its parked result must have echoed back through the turn.
          const echoed = events.some(
            (e) => e.type === "message.delta" && (e as { text?: string }).text?.includes("LIVE_EXACT_OK"),
          );
          expect(echoed).toBe(true);
        }
        // Zero parked calls remain for any non-allowlisted name.
        expect(bridge.pendingCount()).toBe(0);
        await session.close();
      }
    } finally {
      await host.close();
    }
  }, { timeout: 420_000 });
});
