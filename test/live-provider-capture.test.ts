/**
 * Live gate 1 — outbound provider request tool definitions (pinned runtime).
 *
 * Gated on ZCODE_LIVE=1; skipped otherwise. Proves the *effective provider
 * payload* `tools[]` via TEST-ONLY MITM fixture (`test/capture-proxy-fixture.ts`,
 * never published). Asserts every relevant model request is valid parsed
 * JSON with exact tool sets, endpoint/host/port constrained, no invalid
 * zero-fallback, and terminal turn success. No credentials, prompts,
 * arguments, results, headers, paths, or body hashes are retained.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeHost } from "../src/host.js";
import { ZCodeSession } from "../src/session.js";
import { SessionBridge } from "../src/adapter.js";
import { startCaptureProxy } from "./capture-proxy-fixture.js";
import { writeCaptureEvidence } from "./capture-evidence.js";
import type { HarnessEvent, ToolDefinition } from "../src/events.js";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;
const MODEL = { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" };

/**
 * Optional review artifact: only the safe fields the fixture retains
 * (`toolNames`, `toolCount`) plus environment metadata. Never records prompts,
 * arguments, results, headers, credentials, paths, or body digests. The writer
 * refuses an existing file or symlink (`wx`, mode 0600).
 */
async function writeConfiguredCaptureEvidence(proxy: {
  records: ReadonlyArray<{ toolNames: string[]; toolCount: number }>;
  invalidCount: number;
}): Promise<void> {
  const path = process.env.ZCODE_CAPTURE_EVIDENCE;
  if (!path) return;
  await writeCaptureEvidence({ path, input: { invalidCount: proxy.invalidCount, records: proxy.records } });
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 200));
  }
}

LIVE("live provider capture (outbound tool definitions)", () => {
  test("empty and populated: proxy records exact tool definitions, no secrets retained", async () => {
    const proxy = await startCaptureProxy();
    const host = new ZCodeHost({
      zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
      appVersion: "4.0.0",
      // Explicitly scoped test-only capture config: the production env never
      // inherits a proxy or extra CA from the ambient environment.
      captureProxy: { proxyUrl: proxy.proxyUrl, caFile: proxy.caFile },
    });
    try {
      // Empty allowlist: provider request must carry zero tool definitions.
      {
        const bridge = new SessionBridge();
        bridge.setTools([]);
        const id = `proxy-empty-${Date.now()}`;
        const created = await host.createSession({
          sessionId: id,
          workspace: { workspacePath: process.cwd(), workspaceKey: id },
          model: MODEL,
          toolBridge: bridge,
          tools: [],
        });
        const session = new ZCodeSession(host, created.nativeSessionId, "GLM-5.3-Flash");
        host.registerSink(created.nativeSessionId, {
          handleEvent: (event) => session.handleHarnessEvent(event),
          handleNotification: () => undefined,
        });
        const events: HarnessEvent[] = [];
        const done = (async () => {
          for await (const e of session.subscribe()) {
            events.push(e);
            if (e.type === "turn.terminal" || e.type === "session.closed") return;
          }
        })();
        const before = proxy.records.length;
        await session.send("Reply with exactly: ok", MODEL);
        await Promise.race([
          done,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("empty turn timed out")), 120_000)),
        ]);
        // At least one outbound provider request observed.
        await waitFor(() => proxy.records.length > before, "no proxied outbound request for empty catalog");
        const recs = proxy.records.slice(before);
        expect(recs.length).toBeGreaterThan(0);
        expect(proxy.invalidCount).toBe(0);
        // EVERY relevant request (not one sampled record) must carry the
        // complete exact empty catalog.
        for (const r of recs) {
          expect(r.toolCount).toBe(0);
          expect(r.toolNames).toEqual([]);
          expect(JSON.stringify(r)).not.toContain("Bearer");
        }
        const terminals = events.filter((e) => e.type === "turn.terminal");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]).toMatchObject({ type: "turn.terminal", status: "completed" });
        await session.close();
      }
      // Populated allowlist: provider request must carry exactly the allowed set.
      {
        const shell: ToolDefinition = { name: "shell", description: "Run a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } };
        const bridge = new SessionBridge();
        bridge.setTools([shell]);
        const id = `proxy-pop-${Date.now()}`;
        const created = await host.createSession({
          sessionId: id,
          workspace: { workspacePath: process.cwd(), workspaceKey: id },
          model: MODEL,
          toolBridge: bridge,
          tools: [shell],
        });
        const session = new ZCodeSession(host, created.nativeSessionId, "GLM-5.3-Flash");
        host.registerSink(created.nativeSessionId, {
          handleEvent: (event) => session.handleHarnessEvent(event),
          handleNotification: () => undefined,
        });
        const events: HarnessEvent[] = [];
        const done = (async () => {
          for await (const e of session.subscribe()) {
            events.push(e);
            if (e.type === "turn.terminal" || e.type === "session.closed") return;
          }
        })();
        const before = proxy.records.length;
        await session.send("Reply with exactly: ok", MODEL);
        await Promise.race([
          done,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("populated turn timed out")), 120_000)),
        ]);
        await waitFor(() => proxy.records.length > before, "no proxied outbound request for populated catalog");
        const recs = proxy.records.slice(before);
        expect(recs.length).toBeGreaterThan(0);
        // EVERY relevant request must carry exactly the complete populated
        // catalog — no subset, no extra builtin/unrelated names.
        for (const r of recs) {
          expect(r.toolCount).toBe(1);
          expect(r.toolNames).toEqual(["mcp__opencode__shell"]);
        }
        expect(proxy.invalidCount).toBe(0);
        const terminals = events.filter((e) => e.type === "turn.terminal");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]).toMatchObject({ type: "turn.terminal", status: "completed" });
        await session.close();
      }
      // Safety: nothing credential-shaped was retained on disk or in memory.
      const flat = JSON.stringify(proxy.records);
      expect(flat).not.toMatch(/Bearer\s+[A-Za-z0-9._~-]{8,}/i);
      expect(flat).not.toContain("apiKey");
      expect(flat).not.toContain("zcodejwttoken");
      await writeConfiguredCaptureEvidence(proxy);
    } finally {
      await host.close();
      await proxy.close();
    }
  }, { timeout: 420_000 });
});
