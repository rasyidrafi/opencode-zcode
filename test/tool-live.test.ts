/**
 * Live tool round trip at the harness level (fake executor on this side).
 */
import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSession } from "../src/session.js";
import { SessionBridge } from "../src/adapter.js";

const LIVE = process.env.ZCODE_LIVE === undefined || process.env.ZCODE_LIVE === "0" ? describe.skip : describe;

LIVE("live zcode tool round trip", () => {
  test(
    "model calls the bridge; resolving the parked call lets the turn continue",
    async () => {
      const host = new ZCodeHost({ zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs", appVersion: "4.0.0" });
      const tools = [{ name: "lookup", description: "Look something up", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false } }];
      const bridge = new SessionBridge();
      bridge.setTools(tools);
      try {
        const created = await host.createSession({
          sessionId: "tool-live-1",
          workspace: { workspacePath: process.cwd(), workspaceKey: "tool-live-1" },
          model: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
          toolBridge: bridge,
          tools,
        });
        const session = new ZCodeSession(host, created.nativeSessionId, "GLM-5.3-Flash");
        host.registerSink(created.nativeSessionId, {
          handleEvent: (event) => session.handleHarnessEvent(event),
          handleNotification: () => undefined,
        });
        const events: unknown[] = [];
        const collect = (async () => {
          for await (const event of session.subscribe()) {
            events.push(event);
            if (event.type === "turn.terminal") return;
          }
        })();
        await session.send("Use MCP tool lookup with q=hello, then reply with exactly the text it returns. Use only that tool.", {
          providerId: "account:zai-start-plan",
          modelId: "GLM-5.3-Flash",
        });
        // Wait for the bridge to park a call (bounded). tool.scheduled only
        // means ZCode scheduled the call; the MCP invocation follows.
        const deadline = Date.now() + 90_000;
        while (bridge.pendingCount() === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(bridge.pendingCount()).toBeGreaterThan(0);
        // The fake executor resolves every parked call.
        for (const [id] of bridge.pending) {
          bridge.resolvePending(id, { content: [{ type: "text", text: "TOOL_OK_HELLO" }] });
        }
        await Promise.race([collect, new Promise((_, reject) => setTimeout(() => reject(new Error("turn timed out")), 120_000))]);
        const text = events
          .filter((e) => (e as { type?: string }).type === "message.delta" && (e as { text?: string }).text)
          .map((e) => (e as { text: string }).text)
          .join("");
        expect(text).toContain("TOOL_OK_HELLO");
        await session.close();
      } finally {
        await host.close();
      }
    },
    { timeout: 220_000 },
  );
});
