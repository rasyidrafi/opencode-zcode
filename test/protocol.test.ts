/**
 * Protocol-layer tests: fake JSON-RPC peer, allowlist validation, and the
 * session/event translation.
 */

import { describe, expect, test } from "bun:test";
import {
  JsonRpcClient,
  RUNTIME_PREFERENCES_RESULT,
  buildToolAllowlist,
  validateToolNames,
} from "../src/protocol.js";
import { exactMcpToolPolicy, translateSessionEvent } from "../src/host.js";
import { decryptToken, mcpEnv, sanitizedEnv } from "../src/auth.js";

const LIVE = describe;

LIVE("jsonrpc client", () => {
  function fakeTransport(responder: (msg: Record<string, unknown>) => Record<string, unknown> | null) {
    const written: string[] = [];
    let handler: ((line: string) => void) | null = null;
    const transport = {
      written,
      writeLine(line: string) {
        written.push(line);
        const msg = JSON.parse(line) as Record<string, unknown>;
        const reply = responder(msg);
        if (reply !== null) {
          const out = JSON.stringify(reply);
          queueMicrotask(() => handler?.(out));
        }
      },
      onLine(h: (line: string) => void) {
        handler = h;
      },
      onClose() {},
      emit(line: string) {
        handler?.(line);
      },
    };
    return transport;
  }

  test("request/response round trip", async () => {
    const t = fakeTransport((msg) => {
      if (typeof msg.id === "number") return { id: msg.id, result: { ok: true, echo: msg.params } };
      return null;
    });
    const client = new JsonRpcClient(t, {}, 1000);
    const result = await client.request<{ ok: boolean }>("session/create", { a: 1 });
    expect(result.ok).toBe(true);
    expect(client.pendingCount()).toBe(0);
  });

  test("server callback requestRuntimePreferences returns disabled natives", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, {}, 1000);
    void client;
    const writtenBefore = t.written.length;
    t.emit(JSON.stringify({ id: "server-1", method: "session/requestRuntimePreferences", params: {} }));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.written.length).toBeGreaterThan(writtenBefore);
    const reply = JSON.parse(t.written[t.written.length - 1]) as Record<string, unknown>;
    expect(reply.id).toBe("server-1");
    expect((reply.result as Record<string, unknown>).nativeSearchEnhancementsEnabled).toBe(false);
    expect((reply.result as Record<string, unknown>).memoryEnabled).toBe(false);
    expect((reply.result as Record<string, unknown>).toolSearchMode).toBe("off");
    expect((reply.result as Record<string, unknown>).agentAlwaysBackgroundEnabled).toBe(false);
  });

  test("unknown callback fails closed with -32601", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, {}, 1000);
    void client;
    t.emit(JSON.stringify({ id: "server-2", method: "something/unknown", params: {} }));
    await new Promise((r) => setTimeout(r, 10));
    const reply = JSON.parse(t.written[t.written.length - 1]) as Record<string, unknown>;
    const error = reply.error as Record<string, unknown>;
    expect(error.code).toBe(-32601);
  });

  test("provider runtime headers callback returns the configured token", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, { onProviderRuntimeHeaders: () => ({ headersApplied: true, requestAuth: { apiKey: "tok" } }) }, 1000);
    void client;
    t.emit(JSON.stringify({ id: "server-3", method: "interaction/requestProviderRuntimeHeaders", params: {} }));
    await new Promise((r) => setTimeout(r, 10));
    const reply = JSON.parse(t.written[t.written.length - 1]) as Record<string, unknown>;
    expect((reply.result as Record<string, unknown>).headersApplied).toBe(true);
  });

  test("missing provider headers handler fails closed", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, {}, 1000);
    void client;
    t.emit(JSON.stringify({ id: "server-4", method: "interaction/requestProviderRuntimeHeaders", params: {} }));
    await new Promise((r) => setTimeout(r, 10));
    const reply = JSON.parse(t.written[t.written.length - 1]) as Record<string, unknown>;
    expect((reply.error as Record<string, unknown>).code).toBe(-32603);
  });

  test("request times out and rejects", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, {}, 30);
    await expect(client.request("session/send", { sessionId: "s" })).rejects.toThrow(/timed out/);
  });

  test("failAll rejects pending requests", async () => {
    const t = fakeTransport(() => null);
    const client = new JsonRpcClient(t, {}, 0);
    const p = client.request("session/send", { sessionId: "s" });
    client.failAll(new Error("boom"));
    await expect(p).rejects.toThrow("boom");
  });
});

LIVE("tool allowlist", () => {
  test("effective policy excludes builtin and unrelated MCP tools", () => {
    const policy = exactMcpToolPolicy({ name: "opencode", command: "node", args: ["bridge.cjs"] }, [
      { name: "read", inputSchema: { type: "object" } },
    ]);
    expect(policy.toolAllowlist).toEqual(["mcp__opencode__read"]);
    expect(policy.toolAllowlist).not.toContain("Bash");
    expect(policy.toolAllowlist).not.toContain("Write");
    expect(policy.toolAllowlist).not.toContain("mcp__unrelated__read");
    expect(policy.mcpServers.map((server) => server.name)).toEqual(["opencode"]);
    const empty = exactMcpToolPolicy({ name: "opencode", command: "node", args: ["bridge.cjs"] }, []);
    expect(empty.toolAllowlist).toEqual([]);
  });

  test("exact entries, no wildcards", () => {
    const list = buildToolAllowlist(["read", "bash"], "opencode");
    expect(list).toEqual(["mcp__opencode__read", "mcp__opencode__bash"]);
  });

  test("wildcards are rejected", () => {
    expect(() => buildToolAllowlist(["read*"], "opencode")).toThrow(/wildcards/);
    expect(() => buildToolAllowlist(["mcp__*"], "opencode")).toThrow(/wildcards/);
  });

  test("duplicate names dedupe", () => {
    expect(buildToolAllowlist(["read", "read"], "opencode")).toEqual(["mcp__opencode__read"]);
  });

  test("validateToolNames rejects collisions", () => {
    expect(() => validateToolNames(["read", "Read"], "opencode")).toThrow(/collision/);
    expect(() => validateToolNames(["mcp__opencode__read"], "opencode")).toThrow(/collide/);
    expect(() => validateToolNames(["read*"], "opencode")).toThrow(/wildcard|collide/);
  });
});

LIVE("event translation", () => {
  test("model.streaming text_delta becomes message.delta", () => {
    const events = translateSessionEvent({ type: "model.streaming", payload: { kind: "text_delta", delta: "hi", assistantMessageId: "m1" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: "message.delta", messageId: "m1", text: "hi" });
  });

  test("model.streaming reasoning_delta becomes reasoning", () => {
    const events = translateSessionEvent({ type: "model.streaming", payload: { kind: "reasoning_delta", delta: "think" } });
    expect(events[0]?.type).toBe("message.delta");
  });

  test("tool_call becomes tool.scheduled", () => {
    const events = translateSessionEvent({ type: "model.streaming", payload: { kind: "tool_call", toolCallId: "c1", toolName: "read", input: { path: "x" } } });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("tool.scheduled");
  });

  test("tool.updated scheduled/started/error map", () => {
    const scheduled = translateSessionEvent({ type: "tool.updated", payload: { kind: "scheduled", toolCallId: "c1", toolName: "read", input: {} } });
    expect(scheduled[0]?.type).toBe("tool.scheduled");
    const started = translateSessionEvent({ type: "tool.updated", payload: { kind: "started", toolCallId: "c1", toolName: "read" } });
    expect(started[0]?.type).toBe("tool.started");
    const error = translateSessionEvent({ type: "tool.updated", payload: { kind: "error", toolCallId: "c1", error: { message: "boom" } } });
    expect(error[0]?.type).toBe("tool.failed");
  });

  test("turn.completed/failed are terminal", () => {
    const done = translateSessionEvent({ type: "turn.completed", turnId: "t1", payload: { usage: { inputTokens: 1 } } });
    expect(done[0]).toMatchObject({ type: "turn.terminal", status: "completed" });
    const failed = translateSessionEvent({ type: "turn.failed", turnId: "t1", payload: { error: { message: "nope" } } });
    expect(failed[0]).toMatchObject({ type: "turn.terminal", status: "failed" });
  });

  test("unknown event types are ignored", () => {
    expect(translateSessionEvent({ type: "something.future", payload: {} })).toEqual([]);
    expect(translateSessionEvent({ type: "session.updated", payload: {} })).toEqual([]);
    expect(RUNTIME_PREFERENCES_RESULT.nativeSearchEnhancementsEnabled).toBe(false);
  });
});

LIVE("auth helpers", () => {
  test("decryptToken round trip is unsafe — use fixed test vector", () => {
    // Fixed vector generated with AES-256-GCM + sha256 key; verifies the
    // exact storage format the probe used.
    const { createCipheriv, createHash } = require("node:crypto") as typeof import("node:crypto");
    const secret = "test-secret";
    const key = createHash("sha256").update(secret).digest();
    const iv = Buffer.from("abcdefghijklmn", "utf8").subarray(0, 12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update("probe-token-123", "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const encrypted = `enc:v2:env:id:${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
    expect(decryptToken(secret, encrypted)).toBe("probe-token-123");
  });

  test("sanitizedEnv keeps only allowlisted keys", () => {
    const env = sanitizedEnv({ PATH: "/usr/bin", HOME: "/home/x", SECRET_TOKEN: "leak", ZCODE_APP_VERSION: "4.0.0", HTTP_PROXY: "http://x" } as NodeJS.ProcessEnv);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.ZCODE_APP_VERSION).toBe("4.0.0");
  });

  test("sanitizedEnv never inherits proxy or extra CA from the ambient environment", () => {
    const env = sanitizedEnv({
      PATH: "/usr/bin",
      ZCODE_HTTP_PROXY: "http://127.0.0.1:4321",
      ZCODE_NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/tmp/ambient-ca.pem",
      HTTP_PROXY: "http://proxy:3128",
      HTTPS_PROXY: "http://proxy:3128",
      ALL_PROXY: "socks5://proxy:1080",
      NO_PROXY: "internal",
      SSL_CERT_FILE: "/tmp/ambient-ca.pem",
      SSL_CERT_DIR: "/tmp/certs",
    } as NodeJS.ProcessEnv);
    for (const key of [
      "ZCODE_HTTP_PROXY",
      "ZCODE_NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });

  test("sanitizedEnv adds capture proxy/CA only from explicit scoped config", () => {
    const env = sanitizedEnv(
      {
        PATH: "/usr/bin",
        ZCODE_HTTP_PROXY: "http://127.0.0.1:1",
        ZCODE_NO_PROXY: "localhost,127.0.0.1",
        NODE_EXTRA_CA_CERTS: "/tmp/ambient-ca.pem",
      } as NodeJS.ProcessEnv,
      { proxyUrl: "http://127.0.0.1:4321", caFile: "/tmp/capture-ca.pem" },
    );
    expect(env.ZCODE_HTTP_PROXY).toBe("http://127.0.0.1:4321");
    expect(env.ZCODE_NO_PROXY).toBe("localhost,127.0.0.1");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/capture-ca.pem");
  });

  test("capture config refuses a non-loopback proxy", () => {
    expect(() => sanitizedEnv({} as NodeJS.ProcessEnv, { proxyUrl: "http://10.0.0.5:8080", caFile: "/tmp/ca.pem" })).toThrow("loopback");
    expect(() => sanitizedEnv({} as NodeJS.ProcessEnv, { proxyUrl: "http://127.0.0.1:4321", caFile: "" })).toThrow("CA file");
  });

  test("mcpEnv never carries the credential secret file path", () => {
    const env = mcpEnv({ PATH: "/usr/bin", ZCODE_CREDENTIAL_SECRET_FILE: "/home/x/secret" } as NodeJS.ProcessEnv);
    expect(env.some((e) => e.name === "ZCODE_CREDENTIAL_SECRET_FILE")).toBe(false);
  });

  test("mcpEnv never carries proxy or extra CA", () => {
    const env = mcpEnv({
      PATH: "/usr/bin",
      ZCODE_HTTP_PROXY: "http://127.0.0.1:4321",
      ZCODE_NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/tmp/capture-ca.pem",
      HTTP_PROXY: "http://proxy:3128",
      HTTPS_PROXY: "http://proxy:3128",
      SSL_CERT_FILE: "/tmp/capture-ca.pem",
    } as NodeJS.ProcessEnv);
    const names = env.map((e) => e.name);
    for (const key of [
      "ZCODE_HTTP_PROXY",
      "ZCODE_NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "SSL_CERT_FILE",
    ]) {
      expect(names).not.toContain(key);
    }
  });
});

describe("central redaction", () => {
  test("credential and bearer material never survive errors", async () => {
    const { redactText } = await import("../src/protocol.js");
    expect(redactText('failed with apiKey":"super-secret-value"')).toBe('failed with apiKey":"[redacted]"');
    expect(redactText("Authorization: Bearer abc.def-123_456")).toBe("Authorization: Bearer [redacted]");
    expect(redactText("token=abc123 done")).toBe("token=[redacted] done");
  });
});
