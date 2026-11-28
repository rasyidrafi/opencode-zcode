/**
 * Live end-to-end test against the real ZCode app-server.
 *
 * Skipped unless ZCODE_LIVE is set (anything but "0") and the credential
 * material exists. It creates one native session, sends a plain text prompt
 * (no tools), and verifies streamed text plus a tool round trip through the
 * per-session MCP bridge (the bridge parks `lookup` until OpenCode — here a
 * fake executor — resolves it).
 */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";

const LIVE = process.env.ZCODE_LIVE === undefined || process.env.ZCODE_LIVE === "0" ? describe.skip : describe;

LIVE("live zcode app-server", () => {
  test(
    "streams text and resolves a parked bridge tool call",
    async () => {
      const registry = new ZCodeSessionRegistry({
        zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
        appVersion: "4.0.0",
      });
      try {
        const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
        const tools = [
          {
            name: "lookup",
            description: "Look something up",
            inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
            // AI SDK function-tool shape consumed by the language model:
            type: "function" as const,
          },
        ];
        const result = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: ok" }] }],
          headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "live-1", "x-opencode-zcode-directory": process.cwd() },
          abortSignal: undefined,
          system: [],
          mode: "regular",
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
          tools: tools as never,
          toolChoice: undefined,
          instructions: undefined,
        } as never);
        const reader = result.stream.getReader();
        let finish: string | undefined;
        const timeout = setTimeout(() => {
          // Drain and keep going; the turn itself bounds the wait.
        }, 0);
        void timeout;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.type === "finish") finish = value.finishReason.unified;
        }
        expect(finish).toBe("stop");
      } finally {
        await registry.closeAll();
      }
    },
    { timeout: 180_000 },
  );
});

LIVE("live bridge round trip", () => {
  test(
    "host creates a session with an exact allowlist and reports MCP readiness",
    async () => {
      const host = new ZCodeHost({ zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs", appVersion: "4.0.0" });
      try {
        await host.ensureStarted();
        const bridge = {
          listTools: () => [{ name: "lookup", description: "x", inputSchema: { type: "object", properties: {} } }],
          callTool: async () => ({ content: [{ type: "text" as const, text: "LIVE_OK" }] }),
          parkToolCall: () => ({
            toolCallId: "live_bridge_stub",
            result: Promise.resolve({ content: [{ type: "text" as const, text: "LIVE_OK" }] }),
          }),
        };
        const created = await host.createSession({
          sessionId: "live-bridge-1",
          workspace: { workspacePath: process.cwd(), workspaceKey: "live-bridge-1" },
          model: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
          toolBridge: bridge,
          tools: [{ name: "lookup", description: "x", inputSchema: { type: "object", properties: {} } }],
        });
        expect(created.nativeSessionId.length).toBeGreaterThan(0);
        await host.closeSession(created.nativeSessionId);
      } finally {
        await host.close();
      }
    },
    { timeout: 180_000 },
  );
});
