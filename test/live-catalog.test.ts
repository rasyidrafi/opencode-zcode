/** Live behavioral check that only the configured ZCode MCP tool is exposed. */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSession } from "../src/session.js";
import { SessionBridge } from "../src/adapter.js";
import type { HarnessEvent, ToolDefinition } from "../src/events.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;
const HOST_OPTIONS = {
  zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
  appVersion: "4.0.0",
};
const MODEL = { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" };

async function setupRegistryTurn(registry: ZCodeSessionRegistry, id: string, tools: ToolDefinition[], prompt: string) {
  const live = await registry.get(id, process.cwd(), undefined, "GLM-5.3-Flash", tools);
  live.setActiveTurn(true);
  const session = live.native;
  const events: HarnessEvent[] = [];
  const collect = (async () => {
    for await (const event of session.subscribe()) {
      events.push(event);
      if (event.type === "turn.terminal" || event.type === "session.closed") return;
    }
  })();
  await session.send(prompt, MODEL);
  return { live, events, collect };
}

async function startTurn(host: ZCodeHost, id: string, tools: ToolDefinition[], content: string) {
  const bridge = new SessionBridge();
  bridge.setTools(tools);
  const created = await host.createSession({
    sessionId: id,
    workspace: { workspacePath: process.cwd(), workspaceKey: id },
    model: MODEL,
    toolBridge: bridge,
    tools,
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
  await session.send(content, MODEL);
  return { bridge, session, events, completed };
}

async function waitUntil(predicate: () => boolean, message: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

LIVE("live native tool catalog observations", () => {
  test("provider counts and bridge list reflect empty and populated catalogs", async () => {
    const registry = new ZCodeSessionRegistry(HOST_OPTIONS);
    const host = registry.hostInstance;
    try {
      const allowed: ToolDefinition[] = [{
        name: "lookup",
        description: "Return a fixed catalog-probe result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }];
      const populated = await setupRegistryTurn(
        registry,
        `catalog-populated-${Date.now()}`,
        allowed,
        "Use the single available MCP tool lookup exactly once, then reply with its exact result. Do not call any other tool.",
      );
      const populatedNames = await populated.live.waitForNativeToolList(15_000);
      expect(populatedNames).toEqual(["lookup"]);
      await waitUntil(
        () => populated.live.bridge.pendingCount() > 0 || populated.events.some((event) => event.type === "turn.terminal"),
        "the populated catalog turn did not complete or call a tool",
      );
      await waitUntil(() => populated.live.providerToolCount !== undefined, "native model_request toolCount was not reported");
      expect(populated.live.providerToolCount).toBe(1);
      expect(populated.live.bridge.pendingCount()).toBeGreaterThan(0);
      const ids = [...populated.live.bridge.pending.keys()];
      expect(ids).toHaveLength(1);
      for (const id of ids) {
        populated.live.resolvePending(id, { content: [{ type: "text", text: "LIVE_CATALOG_LOOKUP_OK" }] });
      }
      await Promise.race([
        populated.collect,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("populated turn did not complete")), 120_000)),
      ]);
      const scheduled = populated.events.filter((event) => event.type === "tool.scheduled");
      expect(scheduled.map((event) => event.type === "tool.scheduled" ? event.call.name : "")).toContain("mcp__opencode__lookup");
      expect(populated.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
      expect(populated.live.bridge.pendingCount()).toBe(0);

      const empty = await setupRegistryTurn(
        registry,
        `catalog-empty-${Date.now()}`,
        [],
        "This session has no tools. Still try requesting these exact names and do not substitute another tool: builtin Bash; unrelated MCP tool mcp__unrelated__secret. Report if unavailable.",
      );
      await waitUntil(() => empty.live.providerToolCount !== undefined, "native model_request toolCount was not reported for empty catalog");
      expect(empty.live.providerToolCount).toBe(0);
      expect(await empty.live.waitForNativeToolList(15_000)).toEqual([]);
      await Promise.race([
        empty.collect,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("empty-catalog turn did not complete")), 120_000)),
      ]);
      const attempted = empty.events.filter((event) => event.type === "tool.scheduled");
      expect(attempted.map((event) => event.type === "tool.scheduled" ? event.call.name : "")).not.toContain("Bash");
      expect(attempted.map((event) => event.type === "tool.scheduled" ? event.call.name : "")).not.toContain("mcp__unrelated__secret");
      expect(empty.live.bridge.pendingCount()).toBe(0);
      expect(empty.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
      await registry.closeAll();

    } finally {
      await host.close();
    }
  }, { timeout: 360_000 });
});
