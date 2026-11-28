/**
 * Offline frame tests for the two findings that previously had no
 * representative coverage:
 *
 * - The pinned runtime's `session/event` envelope: the wire event type is
 *   the OUTER `params.type` (`model.streaming`, `tool.updated`,
 *   `turn.completed`, `session.updated`); `kind`/`toolName`/`toolCount`
 *   live in the INNER `params.payload`. Representative frames (shape only,
 *   synthetic ids/names) parsed through the production translator.
 * - The provider-facing tool definitions captured at the LanguageModelV3
 *   boundary: a fake recording host captures the exact `tools` array the
 *   in-process harness hands to `session/create` for empty and populated
 *   allowlists. These are DEFINITIONS (names), not chosen calls/counts —
 *   the model never has to call anything for this to prove the list.
 * - The bridge MCP response echoes the request JSON-RPC id verbatim.
 *
 * No secrets, prompts, or tool arguments are logged.
 */

import { describe, expect, test } from "bun:test";
import { translateSessionEvent } from "../src/host.js";
import { SessionBridge } from "../src/adapter.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import { startToolBridgeServer } from "../src/bridge.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

function frame(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return { deliveryKind: "desktop-continuous", eventId: "evt-synthetic", payload, seq: 1, sessionId: "sess-synthetic", timestamp: 1, traceId: "trace-synthetic", turnId: "turn-synthetic", type };
}

describe("representative session/event frames (outer type + inner payload)", () => {
  test("model.streaming tool_call frame yields the wire tool name", () => {
    const events = translateSessionEvent(frame("model.streaming", { kind: "tool_call", toolCallId: "call-synthetic", toolName: "mcp__opencode__shell", input: {}, assistantMessageId: "msg-synthetic" }));
    expect(events).toEqual([{ type: "tool.scheduled", call: { id: "call-synthetic", name: "mcp__opencode__shell", input: {} } }]);
  });

  test("model.streaming text frame yields text; reasoning yields reasoning", () => {
    expect(translateSessionEvent(frame("model.streaming", { kind: "text_delta", delta: "hi", assistantMessageId: "m1" }))[0]).toEqual({ type: "message.delta", messageId: "m1", text: "hi" });
    expect(translateSessionEvent(frame("model.streaming", { kind: "reasoning_delta", delta: "think", assistantMessageId: "m1" }))[0]).toEqual({ type: "message.delta", messageId: "m1", reasoning: "think" });
  });

  test("tool.updated scheduled/started/error frames map to scheduled/started/failed", () => {
    expect(translateSessionEvent(frame("tool.updated", { kind: "scheduled", toolCallId: "c1", toolName: "mcp__opencode__shell" }))[0]).toEqual({ type: "tool.scheduled", call: { id: "c1", name: "mcp__opencode__shell", input: {} } });
    expect(translateSessionEvent(frame("tool.updated", { kind: "started", toolCallId: "c1", toolName: "mcp__unrelated__secret" }))[0]).toEqual({ type: "tool.started", callId: "c1", name: "mcp__unrelated__secret" });
    expect(translateSessionEvent(frame("tool.updated", { kind: "error", toolCallId: "c1", error: { message: "boom" } }))[0]).toEqual({ type: "tool.failed", callId: "c1", message: "boom" });
  });

  test("turn.completed/failed and session.updated toolCount frames", () => {
    expect(translateSessionEvent(frame("turn.completed", { usage: { inputTokens: 3 } }))).toEqual([{ type: "turn.terminal", turnId: "turn-synthetic", status: "completed", failure: undefined, tokenUsage: { inputTokens: 3 } }]);
    expect(translateSessionEvent(frame("turn.failed", { error: { message: "nope" } }))[0]).toMatchObject({ type: "turn.terminal", status: "failed" });
    expect(translateSessionEvent(frame("session.updated", { toolCount: 1 }))).toEqual([{ type: "model.catalog", toolCount: 1 }]);
    expect(translateSessionEvent(frame("session.updated", { toolCount: 0 }))).toEqual([{ type: "model.catalog", toolCount: 0 }]);
  });
});

describe("provider-facing definitions captured at the model boundary", () => {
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

  test("captured createSession tools are the exact allowlist names (populated)", async () => {
    const host = recordingHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = [
      { type: "function" as const, name: "shell", description: "Run.", inputSchema: { type: "object" } },
      { type: "function" as const, name: "read", description: "Read.", inputSchema: { type: "object" } },
    ];
    const result = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "frames-pop", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    expect(host.created).toHaveLength(1);
    // Exact definitions, in order, with the production wire names derivable
    // as mcp__opencode__<name> (see wireToolName); competitor/builtin names absent.
    expect(host.created[0].tools.map((t) => t.name)).toEqual(["shell", "read"]);
    void result;
    await registry.closeAll();
  });

  test("captured createSession tools are empty for an empty allowlist", async () => {
    const host = recordingHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const result = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "frames-empty", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    expect(host.created).toHaveLength(1);
    expect(host.created[0].tools).toEqual([]);
    void result;
    await registry.closeAll();
  });

  test("toolChoice none captures an empty definition set despite offered tools", async () => {
    const host = recordingHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const fnTools = [{ type: "function" as const, name: "shell", description: "Run.", inputSchema: { type: "object" } }];
    const result = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: fnTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "frames-none", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "none" },
    } as never);
    expect(host.created).toHaveLength(1);
    expect(host.created[0].tools).toEqual([]);
    void result;
    await registry.closeAll();
  });
});

describe("bridge MCP response echoes the request JSON-RPC id", () => {
  async function mcpCall(server: { url: string; token: string }, body: Record<string, unknown>) {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { id?: unknown; result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { code?: number } };
  }

  test("tools/call response id matches the request id (success, unknown, denied)", async () => {
    const bridge = new SessionBridge();
    bridge.setTools([{ name: "shell", inputSchema: { type: "object" } }]);
    const server = await startToolBridgeServer(bridge);
    try {
      const ok = mcpCall(server, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } });
      await new Promise((r) => setTimeout(r, 50));
      for (const [callId] of bridge.pending) bridge.resolvePending(callId, { content: [{ type: "text", text: "ok" }] });
      const okBody = await ok;
      expect(okBody.id).toBe(7);
      expect(okBody.result?.isError).toBeUndefined();

      const unknown = await mcpCall(server, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mcp__unrelated__secret", arguments: {} } });
      expect(unknown.id).toBe(8);
      expect(unknown.result?.isError).toBe(true);

      const denied = mcpCall(server, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } });
      await new Promise((r) => setTimeout(r, 50));
      for (const [callId] of bridge.pending) bridge.resolvePending(callId, { content: [{ type: "text", text: "denied-synthetic" }], isError: true });
      const deniedBody = await denied;
      expect(deniedBody.id).toBe(9);
      expect(deniedBody.result?.isError).toBe(true);
      expect(deniedBody.result?.content?.[0]?.text).toBe("denied-synthetic");
    } finally {
      await server.close();
    }
  });
});
