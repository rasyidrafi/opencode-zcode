/**
 * Real (non-skipped) correlation regressions for the two shapes the live
 * gates require, exercised at the harness/SDK boundary without a model:
 *
 * - Offline: an `execution-denied` output (the exact AI SDK shape OpenCode
 *   feeds back after its permission layer refuses to execute) resolves the
 *   ORIGINAL parked `tools/call` promise with `isError: true`, and the
 *   continuation `doStream` for that result sends nothing to the native
 *   turn (the same turn resumes; it is not a second send).
 * - Offline HTTP: the bridge loopback answers `tools/call` with `isError:
 *   true` for a denied resolution and `isError: true` without parking for
 *   builtin/unrelated names, against both an empty catalog and a populated
 *   allowlist. These prove the identity path the live gate must repeat;
 *   they do NOT prove the model-visible catalog (see test/live-catalog).
 *
 * No secrets, prompts, or tool arguments are logged: assertions use fixed
 * synthetic ids and a fixed denial reason.
 */

import { describe, expect, test } from "bun:test";
import { SessionBridge } from "../src/adapter.js";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel, toToolResult } from "../src/language-model.js";
import { startToolBridgeServer } from "../src/bridge.js";
import type { SafeTraceRecord } from "../src/protocol.js";
import { wireToolName } from "../src/bridge.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const tools: ToolDefinition[] = [{ name: "shell", inputSchema: { type: "object" } }];
const functionTools = tools.map((tool) => ({
  type: "function" as const,
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
}));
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

function fakeHost() {
  const sinks = new Map<string, { handleEvent: (event: HarnessEvent) => void }>();
  const sent: Array<{ sessionId: string; content: string }> = [];
  const host = {
    sent,
    registerSink(sessionId: string, sink: { handleEvent: (event: HarnessEvent) => void }) {
      sinks.set(sessionId, sink);
    },
    emit(sessionId: string, event: HarnessEvent) {
      sinks.get(sessionId)?.handleEvent(event);
    },
    async createSession(input: { sessionId: string; toolBridge: HarnessToolBridge; tools: readonly ToolDefinition[] }) {
      return { nativeSessionId: `native-${input.sessionId}`, snapshot: {} };
    },
    async send(sessionId: string, content: string) {
      sent.push({ sessionId, content });
    },
    async stop() {},
    async closeSession() {},
    async usage() {
      return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
    async close() {},
  };
  return host;
}

describe("denied result correlates to the original parked call", () => {
  test("toToolResult maps execution-denied to isError true", () => {
    const denied = toToolResult({
      toolCallId: "denied-1",
      toolName: "shell",
      output: { type: "execution-denied", reason: "denied-synthetic" },
    });
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual([{ type: "text", text: "denied-synthetic" }]);
    const deniedNoReason = toToolResult({
      toolCallId: "denied-2",
      toolName: "shell",
      output: { type: "execution-denied" },
    });
    expect(deniedNoReason.isError).toBe(true);
    expect(deniedNoReason.content[0].text.length).toBeGreaterThan(0);
    const allowed = toToolResult({
      toolCallId: "ok-1",
      toolName: "shell",
      output: { type: "text", value: "allowed-synthetic" },
    });
    expect(allowed.isError).toBe(false);
  });

  test("execution-denied resolves the parked MCP promise; continuation sends nothing", async () => {
    const host = fakeHost();
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const r1 = await model.doStream({
      ...base,
      prompt: [{ role: "user", content: [{ type: "text", text: "use shell once" }] }],
      tools: functionTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "deny-corr-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    const live = registry.peek("deny-corr-1");
    if (live === undefined) throw new Error("no live session");
    // The native turn parks the original MCP invocation.
    const parked = live.bridge.callTool({ id: "wire-deny-1", name: "shell", input: { command: "synthetic" } });
    const reader = r1.stream.getReader();
    const parts: Array<{ type: string; toolCallId?: string; finishReason?: { unified?: string } }> = [];
    const drain = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return "done";
        parts.push(value as { type: string; toolCallId?: string; finishReason?: { unified?: string } });
        if ((value as { type: string }).type === "finish") return "finished";
      }
    })();
    expect(await Promise.race([drain, new Promise((_, reject) => setTimeout(() => reject(new Error("first step hung")), 3_000))])).toBe("finished");
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("tool-calls");
    const emitted = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId as string);
    expect(emitted).toHaveLength(1);
    expect(live.bridge.pendingCount()).toBe(1);

    // Zero executor invocations: OpenCode never executed, so the very same
    // parked promise must settle with the denial — nothing else resolves it.
    const sendsBefore = host.sent.length;
    const r2 = await model.doStream({
      ...base,
      prompt: [
        { role: "user", content: [{ type: "text", text: "use shell once" }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: emitted[0], toolName: "shell", input: "{}" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: emitted[0], toolName: "shell", output: { type: "execution-denied", reason: "denied-synthetic" } }] },
      ],
      tools: functionTools,
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "deny-corr-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: undefined,
      toolChoice: { type: "auto" },
    } as never);
    // Same native turn resumes: no second `session/send` for a tool-result-only step.
    expect(host.sent.length).toBe(sendsBefore);
    const resolved = await Promise.race([
      parked,
      new Promise((_, reject) => setTimeout(() => reject(new Error("denied parked call never settled")), 3_000)),
    ]) as { content: Array<{ text: string }>; isError?: boolean };
    expect(resolved.isError).toBe(true);
    expect(resolved.content[0].text).toBe("denied-synthetic");
    expect(live.bridge.pendingCount()).toBe(0);

    const reader2 = r2.stream.getReader();
    const drain2 = (async () => {
      while (true) {
        const { done } = await reader2.read();
        if (done) return true;
      }
    })();
    host.emit("native-opencode-deny-corr-1", { type: "turn.terminal", status: "completed" });
    await Promise.race([drain2, new Promise((_, reject) => setTimeout(() => reject(new Error("continuation hung")), 3_000))]);
    await registry.closeAll();
  });
});
  async function mcpCall(server: { url: string; token: string }, body: Record<string, unknown>) {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { id?: unknown; result?: { content?: Array<{ text?: string }>; isError?: boolean; tools?: Array<{ name: string }> }; error?: { code?: number } };
  }

describe("opt-in safe trace emits only identity fields", () => {
  test("bridge MCP request/response share one toolCallId with isError", async () => {
    const bridge = new SessionBridge();
    bridge.setTools(tools);
    const records: SafeTraceRecord[] = [];
    const server = await startToolBridgeServer(bridge, {
      nativeSessionId: "native-trace-1",
      nativeTurnId: () => "turn-trace-1",
      sendCount: () => 1,
      onTrace: (record) => records.push(record),
    });
    try {
      const pending = mcpCall(server, { jsonrpc: "2.0", id: "mcp-req-9", method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } });
      await new Promise((r) => setTimeout(r, 50));
      for (const [id] of bridge.pending) bridge.resolvePending(id, { content: [{ type: "text", text: "denied-trace" }], isError: true });
      const body = await pending;
      expect(body.result?.isError).toBe(true);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        zone: "bridge",
        kind: "mcp-request",
        mcpRequestId: "mcp-req-9",
        mcpResponseId: "mcp-req-9",
        toolCallId: "zcode_tool_1",
        toolName: "mcp__opencode__shell",
        isError: false,
        nativeSessionId: "native-trace-1",
        nativeTurnId: "turn-trace-1",
        sendCount: 1,
      });
      expect(records[1]).toMatchObject({
        zone: "bridge",
        kind: "mcp-response",
        mcpRequestId: "mcp-req-9",
        mcpResponseId: "mcp-req-9",
        toolCallId: "zcode_tool_1",
        toolName: "mcp__opencode__shell",
        isError: true,
        nativeSessionId: "native-trace-1",
        nativeTurnId: "turn-trace-1",
        sendCount: 1,
      });
      expect(JSON.stringify(records)).not.toContain("denied-trace");
      expect(JSON.stringify(records)).not.toContain("Authorization");
    } finally {
      await server.close();
    }
  });
});

describe("bridge HTTP identity: empty and populated allowlists", () => {
  async function mcpCall(server: { url: string; token: string }, body: Record<string, unknown>) {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean; tools?: Array<{ name: string }> }; error?: { code?: number } };
  }

  test("populated catalog: tools/list names match the allowlist; unrelated never park", async () => {
    const bridge = new SessionBridge();
    bridge.setTools(tools);
    const server = await startToolBridgeServer(bridge);
    try {
      // Wire names ZCode actually sends for its own server.
      expect(wireToolName("shell")).toBe("mcp__opencode__shell");
      const listed = await mcpCall(server, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      expect(listed.result?.tools?.map((t) => t.name)).toEqual(["shell"]);
      // Allowed name reaches the bridge (would park) — resolve immediately to avoid hanging.
      const allowedPromise = mcpCall(server, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } });
      await new Promise((r) => setTimeout(r, 50));
      expect(bridge.pendingCount()).toBe(1);
      for (const [id] of bridge.pending) bridge.resolvePending(id, { content: [{ type: "text", text: "ok" }] });
      expect((await allowedPromise).result?.isError).toBeUndefined();
      // Builtin and unrelated MCP names never park and answer isError true.
      for (const name of ["Bash", "Write", "mcp__unrelated__shell", "shellx"]) {
        const body = await mcpCall(server, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: {} } });
        expect(body.result?.isError).toBe(true);
        expect(bridge.pendingCount()).toBe(0);
      }
    } finally {
      await server.close();
    }
  });

  test("empty catalog: every tools/call is isError true without parking", async () => {
    const bridge = new SessionBridge();
    bridge.setTools([]);
    const server = await startToolBridgeServer(bridge);
    try {
      const listed = await mcpCall(server, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      expect(listed.result?.tools).toEqual([]);
      for (const name of ["shell", "Bash", "mcp__opencode__shell", "mcp__unrelated__secret"]) {
        const body = await mcpCall(server, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } });
        expect(body.result?.isError).toBe(true);
        expect(bridge.pendingCount()).toBe(0);
      }
    } finally {
      await server.close();
    }
  });

  test("denied resolution returns isError true to the original MCP response id", async () => {
    const bridge = new SessionBridge();
    bridge.setTools(tools);
    const server = await startToolBridgeServer(bridge);
    try {
      const pending = mcpCall(server, { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } });
      await new Promise((r) => setTimeout(r, 50));
      expect(bridge.pendingCount()).toBe(1);
      for (const [id] of bridge.pending) bridge.resolvePending(id, { content: [{ type: "text", text: "denied-synthetic" }], isError: true });
      const body = await pending;
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toBe("denied-synthetic");
    } finally {
      await server.close();
    }
  });
});
