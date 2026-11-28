/**
 * Bridge tests: the per-session MCP server round trip over HTTP, auth,
 * unknown-tool denial, and catalog validation.
 */

import { describe, expect, test } from "bun:test";
import { normalizeToolName, startToolBridgeServer, validateCatalog, wireToolName } from "../src/bridge.js";

const LIVE = describe;

const tools = [
  {
    name: "lookup",
    description: "Look something up",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
  },
];

function stubBridge(handler: (call: { name: string; input: Record<string, unknown> }) => Promise<{
  content: Array<{ type: "text"; text: string }>;
}>) {
  let seq = 0;
  return {
    listTools: () => tools,
    callTool: handler,
    parkToolCall: (call: { id: string; name: string; input: Record<string, unknown> }) => ({
      toolCallId: `stub_tool_${++seq}`,
      result: handler(call),
    }),
  };
}

LIVE("tool bridge server", () => {
  test("tools/list and tools/call round trip over authenticated HTTP", async () => {
    const bridge = stubBridge(async (call) => ({
      content: [{ type: "text" as const, text: `echo:${call.name}:${JSON.stringify(call.input)}` }],
    }));
    const server = await startToolBridgeServer(bridge);
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const headers = { "content-type": "application/json", authorization: `Bearer ${server.token}` };
      const init = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      });
      expect(init.status).toBe(200);
      const initBody = (await init.json()) as Record<string, unknown>;
      expect((initBody.result as Record<string, unknown>).protocolVersion).toBe("2025-06-18");

      const list = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listBody = (await list.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listBody.result.tools.map((t) => t.name)).toEqual(["lookup"]);

      const call = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lookup", arguments: { q: "hello" } } }),
      });
      const callBody = (await call.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(callBody.result.content[0].text).toContain("echo:lookup");
      expect(callBody.result.content[0].text).toContain("hello");
      expect(callBody.result.isError).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("unauthorized requests are rejected", async () => {
    const server = await startToolBridgeServer(stubBridge(async () => ({ content: [{ type: "text" as const, text: "x" }] })));
    try {
      const res = await fetch(server.url, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("unknown tools are denied without touching the bridge", async () => {
    let called = false;
    const server = await startToolBridgeServer(
      stubBridge(async () => {
        called = true;
        return { content: [{ type: "text" as const, text: "x" }] };
      }),
    );
    try {
      const headers = { "content-type": "application/json", authorization: `Bearer ${server.token}` };
      const res = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "evil", arguments: {} } }),
      });
      const body = (await res.json()) as { result: { isError?: boolean } };
      expect(body.result.isError).toBe(true);
      expect(called).toBe(false);
    } finally {
      await server.close();
    }
  });

  test("unknown MCP methods fail closed", async () => {
    const server = await startToolBridgeServer(stubBridge(async () => ({ content: [{ type: "text" as const, text: "x" }] })));
    try {
      const headers = { "content-type": "application/json", authorization: `Bearer ${server.token}` };
      const res = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
      });
      const body = (await res.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32601);
    } finally {
      await server.close();
    }
  });
});

LIVE("catalog validation", () => {
  test("wire names are exact and prefixed", () => {
    expect(wireToolName("read")).toBe("mcp__opencode__read");
    expect(normalizeToolName("mcp__opencode__read")).toBe("read");
    expect(normalizeToolName("plain")).toBe("plain");
  });

  test("collisions and bad shapes are rejected", () => {
    expect(() => validateCatalog([{ name: "mcp__opencode__read", inputSchema: { type: "object" } }])).toThrow(/collide/);
    expect(() => validateCatalog([{ name: "a", inputSchema: { type: "object" } }, { name: "A", inputSchema: { type: "object" } }])).toThrow(/collision/);
    expect(() => validateCatalog([{ name: "a", inputSchema: undefined as unknown as Record<string, unknown> }])).toThrow(/inputSchema/);
    expect(() => validateCatalog([{ name: "a*", inputSchema: { type: "object" } }])).toThrow(/wildcard/);
  });
});
