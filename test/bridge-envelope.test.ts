/**
 * Strict MCP HTTP envelope regressions: malformed requests and notifications
 * must never park a tool call or emit trace/catalog state, and errors must
 * follow JSON-RPC response semantics.
 */

import { describe, expect, test } from "bun:test";
import { SessionBridge } from "../src/adapter.js";
import { startToolBridgeServer, type ToolBridgeServer } from "../src/bridge.js";
import type { SafeTraceRecord } from "../src/protocol.js";

const tools = [{ name: "shell", inputSchema: { type: "object" } }];

interface BridgeFixture {
  bridge: SessionBridge;
  server: ToolBridgeServer;
  records: SafeTraceRecord[];
  listed: () => number;
  close(): Promise<void>;
}

async function fixture(): Promise<BridgeFixture> {
  const bridge = new SessionBridge();
  bridge.setTools(tools);
  let listed = 0;
  bridge.onToolsListed = () => {
    listed += 1;
  };
  const records: SafeTraceRecord[] = [];
  const server = await startToolBridgeServer(bridge, { onTrace: (record) => records.push(record) });
  return {
    bridge,
    server,
    records,
    listed: () => listed,
    async close() {
      bridge.clearPending(new Error("test complete"));
      await server.close();
    },
  };
}

async function post(server: ToolBridgeServer, body: unknown): Promise<{ status: number; text: string; json: Record<string, unknown> | undefined }> {
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text.length === 0 ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for bridge state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const callParams = { name: "mcp__opencode__shell", arguments: {} };

describe("strict MCP envelope", () => {
  test("invalid envelopes are rejected without parking or emitting", async () => {
    const f = await fixture();
    try {
      const cases: Array<{ body: Record<string, unknown>; expectedId: unknown }> = [
        { body: { jsonrpc: "1.0", id: 1, method: "tools/call", params: callParams }, expectedId: 1 },
        { body: { id: 2, method: "tools/call", params: callParams }, expectedId: 2 },
        { body: { jsonrpc: "2.0", id: true, method: "tools/call", params: callParams }, expectedId: null },
        { body: { jsonrpc: "2.0", id: false, method: "tools/call", params: callParams }, expectedId: null },
        { body: { jsonrpc: "2.0", id: null, method: "tools/call", params: callParams }, expectedId: null },
        { body: { jsonrpc: "2.0", id: { nested: 1 }, method: "tools/call", params: callParams }, expectedId: null },
        { body: { jsonrpc: "2.0", id: [1], method: "tools/call", params: callParams }, expectedId: null },
        { body: { jsonrpc: "2.0", id: 3, method: 42, params: callParams }, expectedId: 3 },
        { body: { jsonrpc: "2.0", id: 4 }, expectedId: 4 },
        { body: { jsonrpc: "2.0", id: 5, method: "" }, expectedId: 5 },
      ];
      for (const item of cases) {
        const res = await post(f.server, item.body);
        expect(res.status).toBe(200);
        expect(res.json?.id).toBe(item.expectedId);
        expect((res.json?.error as { code?: number } | undefined)?.code).toBe(-32600);
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);
      expect(f.listed()).toBe(0);
    } finally {
      await f.close();
    }
  });

  test("missing-id notifications never park, emit, or respond", async () => {
    const f = await fixture();
    try {
      for (const body of [
        { jsonrpc: "2.0", method: "tools/call", params: callParams },
        { jsonrpc: "2.0", method: "tools/list", params: {} },
        { jsonrpc: "2.0", method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      ]) {
        const res = await post(f.server, body);
        expect(res.status).toBe(202);
        expect(res.text).toBe("");
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);
      expect(f.listed()).toBe(0);

      // The same tools/list as a request still works and emits exactly once.
      const listedRequest = await post(f.server, { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} });
      expect(listedRequest.status).toBe(200);
      expect(f.listed()).toBe(1);
    } finally {
      await f.close();
    }
  });

  test("tools/call requires a string or number id; invalid ids are rejected", async () => {
    const f = await fixture();
    try {
      const missing = await post(f.server, { method: "tools/call", params: callParams });
      expect(missing.status).toBe(202);
      expect(missing.text).toBe("");

      for (const id of [null, true, false, { bad: true }, [1]]) {
        const res = await post(f.server, { jsonrpc: "2.0", id, method: "tools/call", params: callParams });
        expect(res.status).toBe(200);
        expect(res.json?.id).toBeNull();
        expect((res.json?.error as { code?: number } | undefined)?.code).toBe(-32600);
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  test("malformed arguments are invalid params and never park or emit", async () => {
    const f = await fixture();
    try {
      const malformedParams: unknown[] = [null, [], "params", 1, true];
      let id = 10;
      for (const params of malformedParams) {
        const res = await post(f.server, { jsonrpc: "2.0", id, method: "tools/call", params });
        expect(res.json?.id).toBe(id);
        expect((res.json?.error as { code?: number } | undefined)?.code).toBe(-32602);
        id += 1;
      }
      for (const args of [null, [], "args", 1, true]) {
        const res = await post(f.server, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: args } });
        expect(res.json?.id).toBe(id);
        expect((res.json?.error as { code?: number } | undefined)?.code).toBe(-32602);
        id += 1;
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);

      // Absent arguments are valid and park exactly one call.
      const accepted = post(f.server, { jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "mcp__opencode__shell" } });
      await waitFor(() => f.bridge.pendingCount() === 1);
      const [parkedId] = [...f.bridge.pending.keys()];
      f.bridge.resolvePending(parkedId, { content: [{ type: "text", text: "ok" }] });
      const acceptedBody = await accepted;
      expect(acceptedBody.json?.id).toBe(100);
      expect((acceptedBody.json?.result as { isError?: boolean } | undefined)?.isError).toBeUndefined();
      expect(f.records).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  test("malformed tool names are invalid params; well-formed unknown names stay tool errors", async () => {
    const f = await fixture();
    try {
      let id = 20;
      for (const name of [undefined, null, 1, true, {}, [], "", " ", "bad name", "bad.name", "bad:name", "bad/name", "a".repeat(65), "mcp__opencode__"]) {
        const res = await post(f.server, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
        expect(res.json?.id).toBe(id);
        expect((res.json?.error as { code?: number } | undefined)?.code).toBe(-32602);
        id += 1;
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);

      for (const name of ["mcp__unrelated__secret", "Bash", "shellx"]) {
        const res = await post(f.server, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
        expect(res.json?.id).toBe(id);
        expect((res.json?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
        id += 1;
      }
      expect(f.bridge.pendingCount()).toBe(0);
      expect(f.records).toHaveLength(0);

      // A valid own tool name without the MCP prefix is accepted.
      const accepted = post(f.server, { jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "shell", arguments: {} } });
      await waitFor(() => f.bridge.pendingCount() === 1);
      const [parkedId] = [...f.bridge.pending.keys()];
      f.bridge.resolvePending(parkedId, { content: [{ type: "text", text: "ok" }] });
      expect((await accepted).json?.result).toBeDefined();
    } finally {
      await f.close();
    }
  });
});
