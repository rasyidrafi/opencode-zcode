/**
 * Offline definition-set checks (no binary, no credentials).
 *
 * BLOCKED: the pinned runtime's actual effective provider payload
 * (its internal `t.tools` after D7e filtering, sent to the hosted
 * endpoint) was NOT measured here and must not be claimed as measured.
 * The app-server talks to the hosted endpoint and cannot be intercepted
 * locally without credentials + a synthetic provider.
 *
 * What this file does prove, through production helpers, is the exact
 * definition set the harness hands to `session/create`:
 *
 *   exactMcpToolPolicy(server, tools).toolAllowlist / mcpServers
 *
 * for empty, populated, and `toolChoice: "none"` inputs, driven end-to-end
 * through `doStream` → registry → recording host. The fake host records
 * the INPUTS our production code hands over; it does not observe the
 * pinned runtime and does not prove what the model saw.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import { BRIDGE_MCP_SERVER_NAME, wireToolName } from "../src/bridge.js";
import { exactMcpToolPolicy } from "../src/host.js";
import type { HarnessEvent, ToolDefinition } from "../src/events.js";

const shell: ToolDefinition = { name: "shell", description: "Run.", inputSchema: { type: "object" } };
const read: ToolDefinition = { name: "read", description: "Read.", inputSchema: { type: "object" } };

function recordingHost() {
  const created: Array<{ tools: readonly ToolDefinition[] }> = [];
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const host = {
    created,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; tools: readonly ToolDefinition[] }) {
      created.push({ tools: [...input.tools] });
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

const base = {
  system: [], mode: "regular" as const, temperature: 0, topP: 1, topK: 40,
  presencePenalty: 0, frequencyPenalty: 0, seed: 1, providerOptions: {}, promptMetadata: {},
  maxOutputTokens: undefined, stopSequences: undefined, titleGeneration: undefined, instructions: undefined,
};

describe("provider-facing definitions (production policy)", () => {
  test("exactMcpToolPolicy emits exact wire names for exactly one server", () => {
    const server = { name: BRIDGE_MCP_SERVER_NAME, command: "node", args: ["bridge.cjs"], env: [], alwaysLoad: true };
    const populated = exactMcpToolPolicy(server, [shell, read]);
    expect(populated.mcpServers.map((s) => s.name)).toEqual(["opencode"]);
    expect(populated.toolAllowlist).toEqual(["mcp__opencode__shell", "mcp__opencode__read"]);
    for (const entry of populated.toolAllowlist) {
      expect(entry.startsWith("mcp__opencode__")).toBe(true);
      expect(entry.includes("*")).toBe(false);
      expect(entry).toBe(wireToolName(entry.slice("mcp__opencode__".length)));
    }
    expect(populated.toolAllowlist).not.toContain("Bash");
    expect(populated.toolAllowlist.some((n) => n.startsWith("mcp__unrelated__"))).toBe(false);
    const empty = exactMcpToolPolicy(server, []);
    expect(empty.toolAllowlist).toEqual([]);
    expect(empty.mcpServers.map((s) => s.name)).toEqual(["opencode"]);
  });

  test("doStream definitions match the policy wire set (populated)", async () => {
    const host = recordingHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = [shell, read].map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
    void await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "schema-pop", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    expect(host.created).toHaveLength(1);
    const definitions = host.created[0].tools;
    expect(definitions.map((t) => t.name)).toEqual(["shell", "read"]);
    const server = { name: BRIDGE_MCP_SERVER_NAME, command: "node", args: ["bridge.cjs"], env: [], alwaysLoad: true };
    expect(exactMcpToolPolicy(server, definitions).toolAllowlist).toEqual(["mcp__opencode__shell", "mcp__opencode__read"]);
    await registry.closeAll();
  });

  test("doStream definitions are empty for an empty allowlist and for toolChoice none", async () => {
    for (const [sessionId, tools, toolChoice] of [
      ["schema-empty", [], { type: "auto" }],
      ["schema-none", [shell], { type: "none" }],
    ] as const) {
      const host = recordingHost();
      const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
      const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
      const fnTools = tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema }));
      void await model.doStream({
        ...base,
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: fnTools,
        headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": sessionId, "x-opencode-zcode-directory": "/tmp" },
        abortSignal: undefined,
        toolChoice: toolChoice as never,
      } as never);
      expect(host.created).toHaveLength(1);
      expect(host.created[0].tools).toEqual([]);
      const server = { name: BRIDGE_MCP_SERVER_NAME, command: "node", args: ["bridge.cjs"], env: [], alwaysLoad: true };
      expect(exactMcpToolPolicy(server, host.created[0].tools).toolAllowlist).toEqual([]);
      await registry.closeAll();
    }
  });
});
