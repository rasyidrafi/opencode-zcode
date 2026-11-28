/**
 * Bridge identity regressions: the SDK id must come back paired with the
 * parked promise for that exact call, while the MCP JSON-RPC id stays
 * separate and keeps its original JSON string/number type. A rejected or
 * duplicate allocation must not borrow another call's id.
 */

import { describe, expect, test } from "bun:test";
import { SessionBridge } from "../src/adapter.js";
import { startToolBridgeServer, type ToolBridgeServer } from "../src/bridge.js";
import type { SafeTraceRecord } from "../src/protocol.js";

const tools = [{ name: "shell", inputSchema: { type: "object" } }];

interface McpResponse {
  id?: unknown;
  result?: { content?: Array<{ text?: string }>; isError?: boolean };
  error?: { code?: number; message?: string };
}

async function mcpCall(server: ToolBridgeServer, body: Record<string, unknown>): Promise<McpResponse> {
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
    body: JSON.stringify(body),
  });
  return (await res.json()) as McpResponse;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for bridge state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function callBody(id: string | number, name = "mcp__opencode__shell"): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } };
}

describe("bridge trace identity", () => {
  test("concurrent calls with the same numeric MCP id keep distinct paired SDK ids", async () => {
    const bridge = new SessionBridge();
    bridge.setTools(tools);
    const records: SafeTraceRecord[] = [];
    const server = await startToolBridgeServer(bridge, { onTrace: (record) => records.push(record) });
    try {
      const first = mcpCall(server, callBody(7));
      const second = mcpCall(server, callBody(7));
      await waitFor(() => bridge.pendingCount() === 2);
      const parkedIds = [...bridge.pending.keys()];
      expect(new Set(parkedIds).size).toBe(2);

      bridge.resolvePending(parkedIds[0], { content: [{ type: "text", text: "denied" }], isError: true });
      bridge.resolvePending(parkedIds[1], { content: [{ type: "text", text: "ok" }] });
      const bodies = await Promise.all([first, second]);
      expect(bodies.filter((body) => body.result?.isError === true)).toHaveLength(1);
      expect(bodies.filter((body) => body.result?.isError === undefined)).toHaveLength(1);
      expect(bodies.map((body) => body.id)).toEqual([7, 7]);

      const requests = records.filter((record) => record.kind === "mcp-request");
      const responses = records.filter((record) => record.kind === "mcp-response");
      expect(requests).toHaveLength(2);
      expect(responses).toHaveLength(2);
      // The numeric MCP id is preserved, not stringified.
      for (const record of requests) {
        expect(record.mcpRequestId).toBe(7);
        expect(typeof record.mcpRequestId).toBe("number");
      }
      expect(new Set(requests.map((record) => record.toolCallId))).toEqual(new Set(parkedIds));
      // Each response is paired with its own request, not whichever call finished last.
      for (const parkedId of parkedIds) {
        const request = requests.find((record) => record.toolCallId === parkedId);
        const response = responses.find((record) => record.toolCallId === parkedId);
        expect(response?.mcpRequestId).toBe(request?.mcpRequestId);
        expect(response?.mcpResponseId).toBe(request?.mcpRequestId);
      }
      expect(responses.find((record) => record.toolCallId === parkedIds[0])?.isError).toBe(true);
      expect(responses.find((record) => record.toolCallId === parkedIds[1])?.isError).toBe(false);
      // No fabricated fallback ids entered the trace.
      expect(records.every((record) => /^zcode_tool_/.test(record.toolCallId ?? ""))).toBe(true);
    } finally {
      bridge.clearPending(new Error("test complete"));
      await server.close();
    }
  });

  test("a duplicate pending allocation is rejected without reusing the first SDK id", async () => {
    const bridge = new SessionBridge(() => "zcode_tool_same");
    bridge.setTools(tools);
    const records: SafeTraceRecord[] = [];
    const server = await startToolBridgeServer(bridge, { onTrace: (record) => records.push(record) });
    try {
      const first = mcpCall(server, callBody(21));
      await waitFor(() => bridge.pendingCount() === 1);
      expect([...bridge.pending.keys()]).toEqual(["zcode_tool_same"]);

      const duplicate = await mcpCall(server, callBody(22));
      expect(duplicate.result?.isError).toBe(true);
      expect(duplicate.result?.content?.[0]?.text).toContain("duplicate pending");
      // The failed allocation neither emits nor misattributes a trace id.
      expect(records.filter((record) => record.kind === "mcp-request")).toHaveLength(1);
      expect(records.some((record) => record.mcpRequestId === 22)).toBe(false);
      expect(records.some((record) => record.kind === "mcp-response")).toBe(false);

      bridge.resolvePending("zcode_tool_same", { content: [{ type: "text", text: "ok" }] });
      const body = await first;
      expect(body.result?.isError).toBeUndefined();
      const response = records.find((record) => record.kind === "mcp-response");
      expect(response?.toolCallId).toBe("zcode_tool_same");
      expect(response?.mcpRequestId).toBe(21);
    } finally {
      bridge.clearPending(new Error("test complete"));
      await server.close();
    }
  });

  test("a call rejected before parking does not inherit the previous call's id", async () => {
    const bridge = new SessionBridge();
    bridge.setTools(tools);
    const records: SafeTraceRecord[] = [];
    const server = await startToolBridgeServer(bridge, { onTrace: (record) => records.push(record) });
    try {
      const first = mcpCall(server, callBody("first"));
      await waitFor(() => bridge.pendingCount() === 1);
      const [firstId] = [...bridge.pending.keys()];
      bridge.resolvePending(firstId, { content: [{ type: "text", text: "ok" }] });
      expect((await first).result?.isError).toBeUndefined();
      expect(records).toHaveLength(2);

      bridge.closeAdmission(new Error("Transport closed"));
      const rejected = await mcpCall(server, callBody("rejected"));
      expect(rejected.error?.code).toBe(-32000);
      // No request/response trace was fabricated from the prior allocation.
      expect(records).toHaveLength(2);
      expect(records.some((record) => record.mcpRequestId === "rejected")).toBe(false);
      expect(records.every((record) => record.toolCallId === firstId)).toBe(true);
    } finally {
      await server.close();
    }
  });
});
