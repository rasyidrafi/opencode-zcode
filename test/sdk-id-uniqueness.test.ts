import { describe, expect, test } from "bun:test";
import { SessionBridge } from "../src/adapter.js";
import { startToolBridgeServer } from "../src/bridge.js";

describe("sdk id uniqueness (reused MCP ids, concurrent duplicates)", () => {
  test("reused MCP id across reconnects yields distinct SDK ids", async () => {
    const bridge = new SessionBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const emitted: string[] = [];
    bridge.setHandler((call) => emitted.push(call.toolCallId));
    const a = bridge.parkToolCall({ id: "1", name: "read", input: {} });
    const b = bridge.parkToolCall({ id: "1", name: "read", input: {} });
    const idA = a.toolCallId;
    const idB = b.toolCallId;
    expect(idA).toBeDefined();
    expect(idB).toBeDefined();
    expect(idA).not.toBe(idB);
    expect(idA).toMatch(/^zcode_tool_/);
    expect(idB).toMatch(/^zcode_tool_/);
    // Each id is paired with its own parked promise entry.
    expect(emitted).toEqual([idA!, idB!]);
    expect([...bridge.pending.keys()]).toEqual([idA!, idB!]);
    expect(bridge.pendingCount()).toBe(2);
    // duplicate detection via adapter duplicate pending id: force same id via nextCallId
    const dupBridge = new SessionBridge(() => "zcode_tool_dup");
    dupBridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const p1 = dupBridge.parkToolCall({ id: "mcp-1", name: "read", input: {} });
    expect(p1.toolCallId).toBe("zcode_tool_dup");
    const rejected = dupBridge.parkToolCall({ id: "mcp-1", name: "read", input: {} });
    expect(rejected.toolCallId).toBeUndefined();
    await expect(rejected.result).rejects.toThrow("duplicate pending");
    // The failed allocation did not disturb the first parked call.
    expect([...dupBridge.pending.keys()]).toEqual(["zcode_tool_dup"]);
    dupBridge.clearPending(new Error("closed"));
    a.result.catch(() => {});
    b.result.catch(() => {});
    p1.result.catch(() => {});
  });

  test("concurrent bridge calls with same MCP id get distinct SDK ids", async () => {
    const bridge = new SessionBridge();
    bridge.setTools([{ name: "shell", inputSchema: { type: "object" } }]);
    const server = await startToolBridgeServer(bridge);
    try {
      async function call(id: number) {
        const res = await fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "mcp__opencode__shell", arguments: {} } }),
        });
        return await res.json() as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
      }
      const p1 = call(5);
      await new Promise(r=>setTimeout(r,30));
      const p2 = call(5); // same MCP id reused concurrently
      await new Promise(r=>setTimeout(r,30));
      expect(bridge.pendingCount()).toBe(2);
      for (const [id] of bridge.pending) bridge.resolvePending(id, { content: [{ type: "text", text: "ok" }] });
      expect((await p1).result?.isError).toBeUndefined();
      expect((await p2).result?.isError).toBeUndefined();
    } finally { await server.close(); }
  });
});
