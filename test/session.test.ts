/**
 * Session/convert/prompt unit tests and registry lifecycle over a fake host.
 */

import { describe, expect, test } from "bun:test";
import { StreamConverter } from "../src/convert.js";
import { fullConversationText, latestUserTurn, toolResultsByCallId } from "../src/prompt.js";
import { toAIUsage } from "../src/session-registry.js";
import { SessionBridge } from "../src/adapter.js";

const LIVE = describe;

LIVE("stream converter", () => {
  test("text and reasoning blocks stay balanced", () => {
    const converter = new StreamConverter();
    const parts = converter.convert({ type: "message.delta", messageId: "m1", text: "hello" });
    expect(parts.map((p) => p.type)).toEqual(["text-start", "text-delta"]);
    const done = converter.convert({ type: "message.completed", messageId: "m1", role: "assistant", text: "hello" });
    expect(done.map((p) => p.type)).toEqual(["text-end"]);
    expect(converter.closeBlocks()).toEqual([]);
  });

  test("completed message without deltas still emits text", () => {
    const converter = new StreamConverter();
    const parts = converter.convert({ type: "message.completed", messageId: "m2", role: "assistant", text: "cached" });
    expect(parts.map((p) => p.type)).toEqual(["text-start", "text-delta", "text-end"]);
  });
});

LIVE("prompt extraction", () => {
  test("latest user turn and full conversation text", () => {
    const prompt = [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ] as unknown as Parameters<typeof latestUserTurn>[0];
    expect(latestUserTurn(prompt)?.text).toBe("second");
    expect(fullConversationText(prompt)).toContain("sys");
    expect(fullConversationText(prompt)).toContain("first");
    expect(fullConversationText(prompt)).toContain("answer");
  });

  test("tool results by call id", () => {
    const prompt = [
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "text", value: "ok" } }] },
    ] as unknown as Parameters<typeof toolResultsByCallId>[0];
    expect(toolResultsByCallId(prompt).get("c1")?.toolName).toBe("read");
  });
});

LIVE("usage mapping", () => {
  test("cached and reasoning portions do not double-count", () => {
    const usage = toAIUsage({ inputTokens: 100, cachedInputTokens: 30, cacheWriteTokens: 10, outputTokens: 50, reasoningTokens: 20 });
    expect(usage.inputTokens.total).toBe(100);
    expect(usage.inputTokens.noCache).toBe(60);
    expect(usage.inputTokens.cacheRead).toBe(30);
    expect(usage.inputTokens.cacheWrite).toBe(10);
    expect(usage.outputTokens.text).toBe(30);
    expect(usage.outputTokens.reasoning).toBe(20);
  });
});

LIVE("session bridge parking", () => {
  test("calls park until resolved; close rejects them", async () => {
    const bridge = new SessionBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    expect(bridge.listTools().map((t) => t.name)).toEqual(["read"]);
    const parked = bridge.parkToolCall({ id: "raw", name: "read", input: {} });
    expect(parked.toolCallId).toBeDefined();
    expect(bridge.pendingCount()).toBe(1);
    bridge.resolvePending(parked.toolCallId!, { content: [{ type: "text", text: "done" }] });
    const result = await parked.result;
    expect(result.content[0].text).toBe("done");
    const stuck = bridge.callTool({ id: "raw2", name: "read", input: {} });
    void stuck;
    bridge.clearPending(new Error("closed"));
    await expect(stuck).rejects.toThrow("closed");
    expect(bridge.pendingCount()).toBe(0);
  });
});
