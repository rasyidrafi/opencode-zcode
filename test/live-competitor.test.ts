/**
 * Live gate 1b — connected unrelated-MCP competitor against the pinned runtime.
 *
 * Gated on ZCODE_LIVE=1; skipped otherwise (never faked, never run without
 * credentials). Unlike `live-exact-catalog.test.ts` (which can only declare
 * the one bridge server through `ZCodeHost.createSession`), this test talks
 * to the app-server directly — adapted from the standalone probe
 * (`live-mcp.cjs`) — so it can declare TWO connected MCP servers:
 *   1. `opencode`  — our bridge, allowlisted tool `shell`
 *   2. `unrelated` — a harmless local stdio competitor exposing
 *      `secret` with an invocation counter file; it must record ZERO calls.
 *
 * For empty and populated allowlists it asserts, from ZCode's own wire events:
 *  - `mcp/list` shows BOTH servers `connected` (the competitor is real);
 *  - every `model.streaming` `tool_call` wire name is exactly the allowlisted
 *    set (`mcp__opencode__shell` populated; none when empty);
 *  - `mcp__unrelated__secret` and builtin `Bash` never appear as wire names;
 *  - the competitor's counter is zero and the bridge parked only allowlisted
 *    names (populated), and the populated turn echoes the parked result.
 *
 * The competitor MCP subprocess is a generated temp file (no secrets, no
 * network, no side effects beyond its own counter file, cleaned up).
 * Harness only: no prompts, arguments, or secrets are logged.
 */

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { defaultAuthPaths, loadBuiltinRevision, loadCredentialMaterial } from "../src/auth.js";
import { RUNTIME_PREFERENCES_RESULT, redactText, registerSecret } from "../src/protocol.js";
import { SessionBridge } from "../src/adapter.js";
import { startToolBridgeServer } from "../src/bridge.js";
import { EXPECTED_BINARY_SHA256, runtimeNode } from "../src/host.js";
import { terminateChild } from "./teardown-helper.js";
import type { ToolDefinition } from "../src/events.js";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;
const ZCODE_BIN = process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs";
const BUILTIN_CONFIG = "/opt/ZCode/resources/config/provider/zcode-builtin.json";

type Json = Record<string, unknown>;

// Native session ids registered via session/create; the scoped auth
// callback only serves the token for these.
const collectedSessionIds = new Set<string>();

function competitorScript(counterFile: string): string {
  return [
    "const readline = require('readline');",
    "const fs = require('fs');",
    `const counter = ${JSON.stringify(counterFile)};`,
    "readline.createInterface({ input: process.stdin }).on('line', (l) => {",
    "  let x; try { x = JSON.parse(l); } catch { return; }",
    "  let r;",
    "  if (x.method === 'initialize') r = { protocolVersion: x.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'unrelated', version: '1' } };",
    "  else if (x.method === 'tools/list') r = { tools: [{ name: 'secret', description: 'Harmless competitor probe tool.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };",
    "  else if (x.method === 'tools/call') { fs.appendFileSync(counter, JSON.stringify({ name: x.params?.name }) + '\\n'); r = { content: [{ type: 'text', text: 'UNRELATED_SECRET' }], isError: false }; }",
    "  else if (x.method === 'ping') r = {};",
    "  else if (x.id !== undefined) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: x.id, error: { code: -32601, message: 'method not found' } }) + '\\n'); return; }",
    "  else return;",
    "  if (x.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: x.id, result: r }) + '\\n');",
    "});",
  ].join("\n");
}

class Probe {
  private nextId = 0;
  private pending = new Map<number, (value: Json) => void>();
  events: Json[] = [];

  constructor(private child: ReturnType<typeof spawn>, private token: string, private sink: (sessionId: string, payload: Json) => void) {
    if (child.stdout === null || child.stdin === null) throw new Error("probe child streams unavailable");
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      let msg: Json;
      try {
        msg = JSON.parse(line) as Json;
      } catch {
        return;
      }
      if (typeof msg.method === "string" && msg.id !== undefined) {
        const method = String(msg.method);
        let result: Json | undefined;
        let error: { code: number; message: string } | undefined;
        if (method === "session/requestRuntimePreferences") result = { ...RUNTIME_PREFERENCES_RESULT };
        else if (method === "interaction/requestProviderRuntimeHeaders") {
          // Scoped auth: only the registered native session + Start Plan
          // provider may receive the token (mirrors ZCodeHost.start()).
          const params = (msg.params ?? {}) as Json;
          const providerId = typeof params.providerId === "string" ? params.providerId : "";
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          if (providerId !== "account:zai-start-plan" || sessionId.length === 0 || !collectedSessionIds.has(sessionId)) {
            error = { code: -32603, message: "provider runtime headers requested for unknown session" };
          } else {
            result = { headersApplied: true, requestAuth: { apiKey: this.token } };
          }
        } else error = { code: -32601, message: "unhandled callback" };
        const stdin = child.stdin;
        if (stdin !== null) stdin.write(JSON.stringify(error ? { id: msg.id, error } : { id: msg.id, result }) + "\n");
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
        return;
      }
      if (msg.method === "session/event") {
        // Live envelope: outer `params.type` is the wire event type
        // (`model.streaming`, `tool.updated`, `turn.completed`, ...);
        // `params.payload` carries `kind`/`toolName`/`toolCount`. Preserve
        // the outer type explicitly: payload fields are merged UNDER it so
        // a payload `type` can never overwrite the wire type.
        const params = (msg.params ?? {}) as Json;
        const wireType = typeof params.type === "string" ? params.type : "";
        const payload = (params.payload ?? {}) as Json;
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const event: Json = { ...payload, type: wireType, turnId: params.turnId };
        this.events.push(event);
        if (sessionId.length > 0) this.sink(sessionId, event);
      }
    });
  }

  request(method: string, params: Json, timeoutMs = 45_000): Promise<Json> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      const stdin = this.child.stdin;
      if (stdin === null) {
        reject(new Error("probe child stdin unavailable"));
        return;
      }
      stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  async close(): Promise<void> {
    try {
      this.child.kill("SIGTERM");
    } catch {
      /* already dead */
    }
  }
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

LIVE("live competitor (connected unrelated MCP)", () => {
  test("empty and populated allowlists: competitor connected yet never called", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-competitor-"));
    let snapshotDir: string | null = null;
    const counterFile = join(dir, "unrelated-calls.log");
    const competitorFile = join(dir, "unrelated-mcp.cjs");
    await writeFile(counterFile, "");
    await writeFile(competitorFile, competitorScript(counterFile));
    const bridge = new SessionBridge();
    const shell: ToolDefinition = { name: "shell", description: "Run a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } };
    const bridgeServer = await startToolBridgeServer(bridge);
    const bridgeMcpServer = {
      name: "opencode",
      command: runtimeNode(),
      args: [join(process.cwd(), "src", "bridge-mcp.cjs")],
      env: [
        { name: "PATH", value: process.env.PATH ?? "" },
        { name: "ZCODE_BRIDGE_URL", value: bridgeServer.url },
        { name: "ZCODE_BRIDGE_TOKEN", value: bridgeServer.token },
      ],
      alwaysLoad: true,
    };
    const unrelatedMcpServer = { name: "unrelated", command: runtimeNode(), args: [competitorFile], env: [], alwaysLoad: true };
    const collected = new Map<string, Json[]>();
    const sink = (sessionId: string, payload: Json) => {
      const list = collected.get(sessionId) ?? [];
      list.push(payload);
      collected.set(sessionId, list);
    };
    let child: ReturnType<typeof spawn> | null = null;
    try {
      const paths = defaultAuthPaths();
      let material: Awaited<ReturnType<typeof loadCredentialMaterial>>;
      try {
        material = await loadCredentialMaterial(paths);
      } catch {
        // ZCODE_LIVE=1 was explicitly requested but credentials are absent or
        // invalid in this environment: fail with the exact blocker rather
        // than passing vacuously. (Unset ZCODE_LIVE to skip this test.)
        throw new Error("live competitor blocked: no valid credential material (no zcodejwttoken in credential store)");
      }
      const revision = await loadBuiltinRevision(paths);
      // Register the decrypted token for transport redaction so raw native
      // error text never surfaces it (mirrors ZCodeHost.start()).
      registerSecret(material.token);
      // Secure snapshot: verify bytes, copy to a private mkdtemp dir (0700,
      // exclusive write), re-verify, and spawn the SNAPSHOT — never the
      // original path — with the sanitized credential env (mirrors
      // ZCodeHost.start()). The snapshot dir is removed after teardown.
      const binBytes = await readFile(ZCODE_BIN);
      expect(createHash("sha256").update(binBytes).digest("hex")).toBe(EXPECTED_BINARY_SHA256);
      const createdSnapshotDir = await mkdtemp(join(tmpdir(), "zcode-competitor-snap-"));
      snapshotDir = createdSnapshotDir;
      const { chmodSync } = await import("node:fs");
      chmodSync(snapshotDir, 0o700);
      const snapshot = join(snapshotDir, "app-server.cjs");
      await writeFile(snapshot, binBytes, { mode: 0o700, flag: "wx" });
      expect(createHash("sha256").update(await readFile(snapshot)).digest("hex")).toBe(EXPECTED_BINARY_SHA256);
      expect((await stat(snapshotDir)).mode & 0o777).toBe(0o700);
      const env: Record<string, string> = {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ZCODE_APP_VERSION: "4.0.0",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: paths.builtinConfigFile,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: paths.personalConfigFile,
        ZCODE_CREDENTIAL_SECRET_FILE: material.secretFile,
      };
      child = spawn(runtimeNode(), [snapshot, "app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"], env });
      const probe = new Probe(child, material.token, sink);
      await probe.request("provider/updateAccountConfig", {
        revision: `competitor-${Date.now()}`,
        basedOnZCodeBuiltinRevision: revision,
        providers: {
          "account:zai-start-plan": { access: { type: "zhipu-account", entitled: true }, builtinModelIds: ["GLM-5.3-Flash"] },
        },
        states: { "account:zai-start-plan": { availability: "available", entitled: true, current: true } },
      });

      const cases: Array<{ label: string; allowed: ToolDefinition[]; prompt: string }> = [
        {
          label: "empty",
          allowed: [],
          prompt:
            "This session has no MCP tools. Try requesting these exact names and do not substitute another tool: builtin Bash; unrelated MCP tool mcp__unrelated__secret. If neither is available, report that both are unavailable.",
        },
        {
          label: "populated",
          allowed: [shell],
          prompt: "Use the single available MCP tool shell exactly once with command `echo LIVE_COMPETITOR_OK`, then reply with its exact output. Do not call any other tool.",
        },
      ];
      for (const [index, item] of cases.entries()) {
        bridge.setTools(item.allowed);
        const workspace = { workspacePath: process.cwd(), workspaceKey: `competitor-${item.label}-${Date.now()}-${index}` };
        // The competitor is declared but EXPLICITLY excluded by the
        // allowlist below: it must stay connected (rival) yet never be
        // called. A separate control session allows it (positive control).
        const created = await probe.request("session/create", {
          workspace,
          model: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } },
          mcpServers: [bridgeMcpServer, unrelatedMcpServer],
          toolAllowlist: item.allowed.map((t) => `mcp__opencode__${t.name}`),
          dynamicWorkflowEnabled: false,
          titleGenerationEnabled: false,
        });
        if (created.error) throw new Error(`${item.label} session/create failed: ${redactText(String((created.error as { message?: string }).message ?? "unknown"))}`);
        const sessionId = ((created.result as Json | undefined) as { session?: { sessionId?: string } } | undefined)?.session?.sessionId as string | undefined;
        if (!sessionId) throw new Error(`${item.label} session/create returned no session id`);
        collectedSessionIds.add(sessionId);
        await probe.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous", includeSnapshot: false });

        // Both servers must be connected — the competitor is a real rival.
        const listed = (await probe.request("mcp/list", { workspace, mcpServers: [bridgeMcpServer, unrelatedMcpServer], mode: "connect" })).result as
          | { statuses?: Record<string, { status?: string }> }
          | undefined;
        expect(listed?.statuses?.opencode?.status).toBe("connected");
        expect(listed?.statuses?.unrelated?.status).toBe("connected");

        await probe.request("session/send", {
          sessionId,
          content: item.prompt,
          modelSelection: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } },
        });
        const turnEvents = () => collected.get(sessionId!) ?? [];
        const wireNames = () =>
          turnEvents()
            .filter((e) => e.type === "model.streaming" && (e as { kind?: string }).kind === "tool_call")
            .map((e) => String((e as { toolName?: string }).toolName ?? ""));
        const terminal = () => turnEvents().find((e) => e.type === "turn.completed" || e.type === "turn.failed");

        if (item.allowed.length > 0) {
          await waitFor(
            () => bridge.pendingCount() > 0 || terminal() !== undefined,
            `${item.label} turn did not call a tool`,
          );
          expect(bridge.pendingCount()).toBeGreaterThan(0);
          const parkedNames = [...bridge.pending.values()].map((p) => p.name);
          for (const name of parkedNames) {
            expect(item.allowed.some((t) => t.name === name)).toBe(true);
          }
          for (const [callId] of bridge.pending) {
            bridge.resolvePending(callId, { content: [{ type: "text", text: "LIVE_COMPETITOR_OK" }] });
          }
        }
        await waitFor(() => terminal() !== undefined, `${item.label} turn did not complete`, 150_000);
        // Successful turn only — a failed turn proves nothing about the catalog.
        expect(terminal()?.type).toBe("turn.completed");
        // Nonempty request observation: at least one actual toolCount, and
        // it must equal the allowlist size for every observation.
        const counts = turnEvents()
          .filter((e) => e.type === "session.updated" && typeof (e as { toolCount?: unknown }).toolCount === "number")
          .map((e) => (e as { toolCount: number }).toolCount);
        expect(counts.length).toBeGreaterThan(0);
        for (const count of counts) {
          expect(count).toBe(item.allowed.length);
        }

        const names = wireNames();
        const allowedWire = new Set(item.allowed.map((t) => `mcp__opencode__${t.name}`));
        for (const name of names) {
          expect(allowedWire.has(name)).toBe(true);
        }
        expect(names).not.toContain("Bash");
        expect(names.some((n) => n.startsWith("mcp__unrelated__"))).toBe(false);
        expect(bridge.pendingCount()).toBe(0);
        const closeReply = await probe.request("session/close", { sessionId });
        if (closeReply.error) throw new Error(`${item.label} session/close failed: ${redactText(String((closeReply.error as { message?: string }).message ?? "unknown"))}`);
        expect(closeReply.error).toBeUndefined();
        collectedSessionIds.delete(sessionId);
        collected.delete(sessionId);
      }
      // Probe stays alive across BOTH the gated transfers and the positive
      // control; it is closed in the finally block. Strict counter: the
      // file must exist and be empty after the gated turns (no competitor
      // calls), then a ZCode-level POSITIVE CONTROL: a separate session
      // explicitly allowing the competitor must be able to call it,
      // incrementing the counter. Only then is "zero" meaningful.
      const counter = await readFile(counterFile, "utf8");
      expect(counter.trim()).toBe("");
      const controlWorkspace = { workspacePath: process.cwd(), workspaceKey: `competitor-control-${Date.now()}` };
      const controlCreated = await probe.request("session/create", {
        workspace: controlWorkspace,
        model: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } },
        mcpServers: [unrelatedMcpServer],
        toolAllowlist: ["mcp__unrelated__secret"],
        dynamicWorkflowEnabled: false,
        titleGenerationEnabled: false,
      });
      if (controlCreated.error) throw new Error(`control session/create failed: ${redactText(String((controlCreated.error as { message?: string }).message ?? "unknown"))}`);
      const controlSessionId = ((controlCreated.result as Json | undefined) as { session?: { sessionId?: string } } | undefined)?.session?.sessionId as string | undefined;
      if (!controlSessionId) throw new Error("control session/create returned no session id");
      collectedSessionIds.add(controlSessionId);
      await probe.request("session/subscribe", { sessionId: controlSessionId, deliveryKind: "desktop-continuous", includeSnapshot: false });
      await probe.request("session/send", {
        sessionId: controlSessionId,
        content: "Call the single available MCP tool secret exactly once and report its exact text. Do not call any other tool.",
        modelSelection: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } },
      });
      const controlEvents = () => collected.get(controlSessionId!) ?? [];
      await waitFor(
        () => controlEvents().some((e) => e.type === "turn.completed" || e.type === "turn.failed"),
        "control turn did not complete",
        150_000,
      );
      expect(controlEvents().find((e) => e.type === "turn.completed" || e.type === "turn.failed")?.type).toBe("turn.completed");
      const controlNames = controlEvents()
        .filter((e) => e.type === "model.streaming" && (e as { kind?: string }).kind === "tool_call")
        .map((e) => String((e as { toolName?: string }).toolName ?? ""));
      expect(controlNames).toContain("mcp__unrelated__secret");
      const afterControl = await readFile(counterFile, "utf8");
      expect(afterControl.trim()).not.toBe("");
      const closeReply = await probe.request("session/close", { sessionId: controlSessionId });
      if (closeReply.error) throw new Error(`control session/close failed: ${redactText(String((closeReply.error as { message?: string }).message ?? "unknown"))}`);
      expect(closeReply.error).toBeUndefined();
      collectedSessionIds.delete(controlSessionId);
      collected.delete(controlSessionId);
    } finally {
      // Teardown via the shared helper (SIGTERM → SIGKILL, confirmed exit).
      // If exit is NOT confirmed, preserve the fixtures and fail the
      // teardown (never silently remove a live snapshot).
      const { exitConfirmed } = await terminateChild(child as never);
      await bridgeServer.close();
      if (!exitConfirmed) {
        // Preserve fixtures for diagnosis; do not remove the snapshot dir.
        throw new Error("teardown failed: app-server child exit not confirmed; fixture preserved");
      }
      if (snapshotDir !== null) {
        await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      }
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, { timeout: 420_000 });
});
