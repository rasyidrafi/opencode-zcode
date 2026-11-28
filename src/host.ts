/**
 * Host: one `zcode.cjs app-server --stdio` process and its JSON-RPC client.
 *
 * The host owns the stdio transport, installs the Start Plan account overlay
 * (`provider/updateAccountConfig`), serves the two server callbacks (runtime
 * preferences with every native auxiliary feature disabled, and the runtime
 * auth headers), and routes `session/event` notifications to session sinks.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { chmodSync } from "node:fs";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { JsonRpcClient, RUNTIME_PREFERENCES_RESULT, redactText, registerSecret, type CallbackHandlers } from "./protocol.js";
import { defaultAuthPaths, loadBuiltinRevision, loadCredentialMaterial, mcpEnv, sanitizedEnv, type AuthPaths, type CaptureProxyConfig } from "./auth.js";
import { BRIDGE_MCP_SERVER_NAME, startToolBridgeServer, validateCatalog } from "./bridge.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "./events.js";

export interface ZCodeHostOptions {
  /** Path to `zcode.cjs`. Default: `/opt/ZCode/resources/glm/zcode.cjs`. */
  zcodeBin?: string;
  /** Opt-in safe trace sink for production boundaries. */
  onTrace?: (record: import("./protocol.js").SafeTraceRecord) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  authPaths?: AuthPaths;
  /** Runtime version reported to the app-server; the probed value is 4.0.0. */
  appVersion?: string;
  onStderr?: (chunk: string) => void;
  /** Test seam: override the bounded CLI-version probe, never the pin check. */
  versionProbe?: (file: string, env: Record<string, string>, signal: AbortSignal) => Promise<string | null>;
  /**
   * Test seam: explicitly scoped loopback capture proxy for the app-server
   * child. Never read from the ambient environment, and never applied to the
   * MCP child. Production callers leave this unset.
   */
  captureProxy?: CaptureProxyConfig;
  onObservedToolCatalog?: (sessionId: string, tools: readonly ToolDefinition[]) => void;
}

export interface SessionSink {
  handleEvent(event: HarnessEvent): void;
  handleNotification(method: string, params: Record<string, unknown>): void;
}

export interface WorkspaceRef {
  workspacePath: string;
  workspaceKey: string;
}

export interface CreateSessionInput {
  sessionId: string;
  workspace: WorkspaceRef;
  model: { providerId: string; modelId: string; reasoningLevel?: string };
  toolBridge: HarnessToolBridge;
  tools: readonly ToolDefinition[];
  titleGenerationEnabled?: boolean;
  dynamicWorkflowEnabled?: boolean;
}

export interface CreatedSession {
  nativeSessionId: string;
  snapshot: unknown;
}

export interface McpListResult {
  statuses: Record<string, { status: string; toolCount: number }>;
}

export interface UsageResult {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const DEFAULT_BIN = "/opt/ZCode/resources/glm/zcode.cjs";

/**
 * SHA-256 of the verified installed build (0.18.0 CLI) of the app-server.
 * The `--version`/`appVersion` header is not the binary identity, so the
 * hash of the executable bytes is what startup verifies.
 */
export const EXPECTED_BINARY_SHA256 =
  "0de95ddd65d7712a3beeccc8ee6de53ea0ce96338eb427e52b2717ba2f3afe19";
const DEFAULT_PROVIDER_ID = "account:zai-start-plan";
const DEFAULT_MODEL_ID = "GLM-5.3-Flash";

export const PROVIDER_ID_FALLBACK = DEFAULT_PROVIDER_ID;
export const MODEL_ID_FALLBACK = DEFAULT_MODEL_ID;

/** The session can see only its one bridge server and exact exposed tools. */
export function exactMcpToolPolicy(
  server: Record<string, unknown>,
  tools: readonly ToolDefinition[],
): { mcpServers: Array<Record<string, unknown>>; toolAllowlist: string[] } {
  validateCatalog(tools);
  return {
    mcpServers: [server],
    toolAllowlist: tools.map((tool) => `mcp__${BRIDGE_MCP_SERVER_NAME}__${tool.name}`),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The app-server bundle requires Node (it uses `node:sea`, which Bun does not
 * implement). When this host runs inside Bun (tests), `process.execPath`
 * points at Bun, so resolve `node` from PATH instead.
 */
export function runtimeNode(): string {
  if (typeof (process.versions as Record<string, string | undefined>).bun === "string") return "node";
  return process.execPath;
}

function bridgeScriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "bridge-mcp.cjs");
}

/** The bridge script source, for tests and packaging checks. */
export const BRIDGE_MCP_SCRIPT = "bridge-mcp.cjs";

async function cliVersion(fileToRun: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(runtimeNode(), [fileToRun, "--version"], { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    let settled = false;
    let aborted = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 10_000);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > 4096) child.kill("SIGKILL");
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (aborted || code !== 0 || out.length > 4096) {
        finish(null);
        return;
      }
      const match = /(\d+\.\d+\.\d+)/.exec(out);
      finish(match ? match[1] : null);
    });
    if (signal?.aborted) onAbort();
  });
}

function redact(message: string, token: string): string {
  const redacted = redactText(message);
  return token.length > 0 ? redacted.split(token).join("[redacted]") : redacted;
}

export { redactText };

/** Translate one `session/event` notification into harness events. */
export function translateSessionEvent(params: Record<string, unknown>): HarnessEvent[] {
  const type = typeof params.type === "string" ? params.type : "";
  const payload = isRecord(params.payload) ? params.payload : {};
  const events: HarnessEvent[] = [];
  const messageId = typeof params.turnId === "string" ? params.turnId : "main";
  switch (type) {
    case "model.streaming": {
      const kind = typeof payload.kind === "string" ? payload.kind : "";
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      const assistantMessageId = typeof payload.assistantMessageId === "string" ? payload.assistantMessageId : messageId;
      if (kind === "text_delta" && delta.length > 0) {
        events.push({ type: "message.delta", messageId: assistantMessageId, text: delta });
      } else if (kind === "reasoning_delta" && delta.length > 0) {
        events.push({ type: "message.delta", messageId: assistantMessageId, reasoning: delta });
      } else if (kind === "tool_call") {
        const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : "";
        const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
        if (toolCallId.length > 0) {
          events.push({ type: "tool.scheduled", call: { id: toolCallId, name: toolName, input: payload.input ?? {} } });
        }
      } else if (kind === "text_end" || kind === "reasoning_end" || kind === "finish") {
        events.push({ type: "message.completed", messageId: assistantMessageId, role: "assistant", text: "" });
      }
      break;
    }
    case "tool.updated": {
      const kind = typeof payload.kind === "string" ? payload.kind : "";
      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : "";
      const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
      if (kind === "scheduled") {
        if (toolCallId.length > 0) {
          events.push({ type: "tool.scheduled", call: { id: toolCallId, name: toolName, input: payload.input ?? {} } });
        }
      } else if (kind === "started") {
        events.push({ type: "tool.started", callId: toolCallId, name: toolName });
      } else if (kind === "progress") {
        events.push({ type: "tool.progress", callId: toolCallId });
      } else if (kind === "error") {
        const error = isRecord(payload.error) && typeof payload.error.message === "string" ? payload.error.message : "tool failed";
        events.push({ type: "tool.failed", callId: toolCallId, message: error });
      }
      break;
    }
    case "turn.started": {
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      events.push({ type: "turn.started", turnId });
      break;
    }
    case "turn.completed":
    case "turn.failed": {
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      const failed = type === "turn.failed";
      const completedFrom = type === "turn.completed" && typeof payload.completedFrom === "string" ? payload.completedFrom : undefined;
      const terminalTurnId = turnId ?? completedFrom;
      const failure = failed
        ? { message: typeof payload.message === "string" ? payload.message : isRecord(payload.error) && typeof payload.error.message === "string" ? payload.error.message : "turn failed" }
        : undefined;
      const usage = isRecord(payload.usage) ? (payload.usage as Record<string, unknown>) : undefined;
      events.push({ type: "turn.terminal", turnId: terminalTurnId, status: failed ? "failed" : "completed", failure, tokenUsage: usage });
      break;
    }
    case "session.closed": {
      events.push({ type: "session.closed" });
      break;
    }
    case "session.updated": {
      // Core model_request is projected to this wire type by the pinned
      // app-server; its toolCount describes the contract passed to the model.
      const toolCount = typeof payload.toolCount === "number" ? payload.toolCount : undefined;
      if (toolCount !== undefined) events.push({ type: "model.catalog", toolCount });
      break;
    }
    case "session.created":
    case "session.resumed":
    case "session.titleUpdated":
    case "turn.steerQueued":
    case "turn.steerDrained":
    case "message.upserted":
    case "message.removed":
    case "part.started":
    case "part.delta":
    case "part.upserted":
    case "part.removed":
    case "permission.requested":
    case "permission.resolved":
    case "userInput.requested":
    case "userInput.resolved":
    case "checkpoint.created":
    case "rewind.triggered":
    case "streamRecovery.updated":
      break;
    default:
      break;
  }
  return events;
}

export class ZCodeHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private client: JsonRpcClient | null = null;
  private token = "";
  private overlayInstalled = false;
  private closed = false;
  private readonly sinks = new Map<string, SessionSink>();
  private readonly bridgeServers = new Map<string, { close(): Promise<void> }>();
  private overlayPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private startupController: AbortController | null = null;
  private closePromise: Promise<void> | null = null;
  private snapshotDir: string | null = null;

  /** The only runtime version this provider is verified against. */
  readonly pinnedRuntimeVersion = "4.0.0";

  /** The CLI version the installed binary must report (0.18.0). */
  readonly pinnedBinaryVersion = "0.18.0";

  constructor(private readonly options: ZCodeHostOptions = {}) {}


  get exited(): Promise<void> {
    return Promise.resolve();
  }

  /** Single-flight spawn: concurrent callers share one startup. */
  async ensureStarted(): Promise<void> {
    if (this.closed) throw new Error("zcode host is closed");
    if (this.startPromise !== null) return this.startPromise;
    this.startupController = new AbortController();
    this.startPromise = this.start().finally(() => {
      // After a rejected startup, reset so a retry can run. This applies
      // even when an overlay step left a client behind.
      if (this.startPromise !== null && !this.closed) {
        if (this.client === null || !this.overlayInstalled) {
          this.startPromise = null;
        }
      }
      this.startupController = null;
    });
    return this.startPromise;
  }

  private async start(): Promise<void> {
    if (this.client !== null) return;
    if (this.closed) throw new Error("zcode host is closed");
    const requested = this.options.appVersion ?? this.pinnedRuntimeVersion;
    if (requested !== this.pinnedRuntimeVersion) {
      throw new Error(
        `zcode runtime version ${requested} is not the pinned ${this.pinnedRuntimeVersion}; refusing to start`,
      );
    }
    // No version probe runs on the source path before the verified
    // snapshot exists. All child executions (probe + app-server) use the
    // snapshot bytes with this sanitized env.
    const env = sanitizedEnv(this.options.env ?? process.env, this.options.captureProxy);
    env.ZCODE_APP_VERSION = this.pinnedRuntimeVersion;
    const paths = this.options.authPaths ?? defaultAuthPaths();
    const material = await loadCredentialMaterial(paths);
    this.assertOpen();
    this.token = material.token;
    registerSecret(this.token);
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = paths.builtinConfigFile;
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = paths.personalConfigFile;
    env.ZCODE_CREDENTIAL_SECRET_FILE = material.secretFile;
    const bin = this.options.zcodeBin ?? DEFAULT_BIN;
    if (!existsSync(bin)) {
      this.token = "";
      throw new Error(`zcode app-server not found: ${bin}`);
    }
    // Trusted bytes: the digest is checked against the installed binary,
    // and the verified file lives at a read-only system path. To close the
    // read-then-spawn window we spawn via a verified snapshot copy whose
    // bytes are the ones hashed.
    const handle = await readFile(bin);
    this.assertOpen();
    const digest = createHash("sha256").update(handle).digest("hex");
    if (digest !== EXPECTED_BINARY_SHA256) {
      this.token = "";
      throw new Error(`zcode app-server binary identity mismatch (sha256 ${digest}); refusing to start`);
    }
    // (Source-path probe removed: any --version run must be against the
    // verified snapshot bytes with the sanitized child env.)
    // Verified snapshot in a private mkdtemp directory (0700): the file is
    // written exclusively and all errors fail closed. A preplanted target
    // in the digest-named file is therefore never executed. The snapshot
    // itself — not the source path — is version-checked and spawned.
    const snapshotDir = await mkdtemp(join(tmpdir(), "zcode-app-server-"));
    if (this.closed) {
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("zcode host is closed");
    }
    try {
      chmodSync(snapshotDir, 0o700);
    } catch (error) {
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`private snapshot directory cannot be secured: ${error instanceof Error ? error.message : String(error)}`);
    }
    const snapshot = join(snapshotDir, "app-server.cjs");
    try {
      await writeFile(snapshot, handle, { mode: 0o700, flag: "wx" });
    } catch (error) {
      this.token = "";
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`verified snapshot write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Re-verify the snapshot bytes and CLI version on the snapshot itself.
    const snapDigest = createHash("sha256").update(await readFile(snapshot)).digest("hex");
    if (snapDigest !== EXPECTED_BINARY_SHA256) {
      this.token = "";
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`zcode app-server snapshot identity mismatch; refusing to start`);
    }
    const startupSignal = this.startupController?.signal ?? new AbortController().signal;
    const snapReported = await (this.options.versionProbe?.(snapshot, env, startupSignal) ?? cliVersion(snapshot, env, startupSignal));
    if (this.closed) {
      this.token = "";
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("zcode host is closed");
    }
    if (snapReported !== this.pinnedBinaryVersion) {
      this.token = "";
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`zcode app-server CLI version ${snapReported ?? "unknown"} does not match pinned ${this.pinnedBinaryVersion}; refusing to start`);
    }
    // The child runs from the verified snapshot; its bytes are removed on
    // process exit or host failure.
    const cleanupSnapshot = () => {
      void rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
    };
    this.assertOpen();
    this.snapshotDir = snapshotDir;
    let child;
    try {
      child = spawn(runtimeNode(), [snapshot, "app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
        env,
        cwd: this.options.cwd ?? process.cwd(),
      });
    } catch (error) {
      this.snapshotDir = null;
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    this.child = child;
    // Bound at spawn: after the child exits, close() can await the real
    // termination before removing the snapshot bytes.
    this.exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    const token = this.token;
    const onStderr = this.options.onStderr;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      onStderr?.(redact(String(chunk), token));
    });
    child.on("error", () => {
      this.client?.failAll(new Error("zcode app-server failed to start"));
      this.notifyTransportDeath();
    });
    const boundChild = child;
    boundChild.on("exit", () => {
      // Child-scoped cleanup: only the current child may clear shared state.
      this.client?.failAll(new Error("zcode app-server exited"));
      if (this.child === boundChild) {
        this.client = null;
        this.startPromise = null;
        this.overlayInstalled = false;
        this.overlayPromise = null;
        if (this.snapshotDir !== null) {
          void rm(this.snapshotDir, { recursive: true, force: true }).catch(() => undefined);
          this.snapshotDir = null;
        }
      }
      this.notifyTransportDeath();
    });
    const transport = {
      writeLine: (line: string) => {
        child.stdin.write(line + "\n");
      },
      onLine: (handler: (line: string) => void) => {
        createInterface({ input: child.stdout }).on("line", handler);
      },
      onClose: (handler: () => void) => {
        child.once("exit", handler);
      },
    };
    const handlers: CallbackHandlers = {
      onRuntimePreferences: () => ({ ...RUNTIME_PREFERENCES_RESULT }),
      onProviderRuntimeHeaders: (params) => {
        // Scope the token to this provider and a known session: never leak
        // it for foreign providers or unknown sessions.
        const providerId = typeof params.providerId === "string" ? params.providerId : "";
        if (providerId !== DEFAULT_PROVIDER_ID) {
          throw new Error(`provider runtime headers requested for ${providerId || "unknown provider"}`);
        }
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        if (sessionId.length === 0 || !this.sinks.has(sessionId)) {
          throw new Error("provider runtime headers requested for unknown session");
        }
        return { headersApplied: true, requestAuth: { apiKey: token } };
      },
      onEvent: (method, params) => {
        if (method !== "session/event") return;
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const sink = this.sinks.get(sessionId);
        if (sink === undefined) return;
        for (const event of translateSessionEvent(params)) {
          try {
            sink.handleEvent(event);
          } catch {
            // A throwing sink must not break the transport loop.
          }
        }
      },
      onUnknownCallback: (method) => {
        // Fail closed: the client already replies -32601 for unknown callbacks.
        void method;
      },
    };
    this.client = new JsonRpcClient(transport, handlers);
    await this.installOverlay(paths);
    this.assertOpen();
  }

  private assertOpen(): void {
    if (this.closed) {
      this.token = "";
      throw new Error("zcode host is closed");
    }
  }

  /** Install the Start Plan account overlay (idempotent). */
  async installOverlay(paths: AuthPaths): Promise<void> {
    if (this.overlayInstalled) return;
    if (this.overlayPromise !== null) return this.overlayPromise;
    this.overlayPromise = (async () => {
      const client = this.client;
      if (client === null) throw new Error("zcode client is not connected");
      const revision = await loadBuiltinRevision(paths);
      const result = await client.request<{ status: string }>("provider/updateAccountConfig", {
        revision: `opencode-${Date.now()}`,
        basedOnZCodeBuiltinRevision: revision,
        providers: {
          [DEFAULT_PROVIDER_ID]: {
            access: { type: "zhipu-account", entitled: true },
            builtinModelIds: [DEFAULT_MODEL_ID],
          },
        },
        states: {
          [DEFAULT_PROVIDER_ID]: { availability: "available", entitled: true, current: true },
        },
      });
      if (result.status !== "received" && result.status !== "unchanged") {
        throw new Error(`provider overlay was not accepted: ${String(result.status)}`);
      }
      this.overlayInstalled = true;
      // The Start Plan overlay must be picked up by the provider registry
      // before session/create validates the model.
      await client.request("provider/refreshRegistry", { reason: "opencode-zcode-overlay" }).catch(() => undefined);
    })().catch((error) => {
      this.overlayPromise = null;
      throw error instanceof Error ? new Error(redact(error.message, this.token)) : error;
    });
    return this.overlayPromise;
  }

  registerSink(sessionId: string, sink: SessionSink): void {
    this.sinks.set(sessionId, sink);
  }

  /** Consumer for transport death: terminate active streams, reject parked
   *  calls, and destroy each session's bridge server. */
  onTransportDeath?: () => void;

  /** Wake every session sink so pumps observe transport death. */
  private notifyTransportDeath(): void {
    for (const sink of this.sinks.values()) {
      try {
        sink.handleEvent({ type: "session.closed" });
      } catch {
        // Ignore.
      }
    }
    this.sinks.clear();
    for (const bridge of this.bridgeServers.values()) {
      void bridge.close().catch(() => undefined);
    }
    this.bridgeServers.clear();
    this.onTransportDeath?.();
  }

  unregisterSink(sessionId: string): void {
    this.sinks.delete(sessionId);
  }

  private requireClient(): JsonRpcClient {
    if (this.client === null) throw new Error("zcode client is not connected");
    return this.client;
  }

  /** Create a native session with an exact MCP tool allowlist. */
  async createSession(input: CreateSessionInput): Promise<CreatedSession> {
    await this.ensureStarted();
    validateCatalog(input.tools);
    const bridge = await startToolBridgeServer(input.toolBridge, {
      onTrace: this.options.onTrace,
    });
    registerSecret(bridge.token);
    const script = bridgeScriptPath();
    const mcpServer = {
      name: BRIDGE_MCP_SERVER_NAME,
      command: runtimeNode(),
      args: [script],
      env: [
        ...mcpEnv(this.options.env ?? process.env),
        { name: "ZCODE_BRIDGE_URL", value: bridge.url },
        { name: "ZCODE_BRIDGE_TOKEN", value: bridge.token },
      ],
      alwaysLoad: true,
    };
    const policy = exactMcpToolPolicy(mcpServer, input.tools);
    const client = this.requireClient();
    let lateNativeId: string | undefined;
    try {
      const result = await client.request<{ session?: { sessionId?: string } } & Record<string, unknown>>("session/create", {
        workspace: {
          workspacePath: input.workspace.workspacePath,
          workspaceKey: input.workspace.workspaceKey,
        },
        model: {
          providerId: input.model.providerId,
          modelId: input.model.modelId,
          // GLM models require a reasoning level; the probed value is "high".
          options: { reasoningLevel: input.model.reasoningLevel ?? "high" },
        },
        ...policy,
        dynamicWorkflowEnabled: input.dynamicWorkflowEnabled ?? false,
        titleGenerationEnabled: input.titleGenerationEnabled ?? false,
      });
      const nativeSessionId =
        (result as { session?: { sessionId?: string } }).session?.sessionId ??
        (typeof result.sessionId === "string" ? result.sessionId : undefined) ??
        input.sessionId;
      lateNativeId = nativeSessionId;
      this.bridgeServers.set(nativeSessionId, bridge);
      bridge.bindTraceIdentity?.({ nativeSessionId });

      try {
        await client.request("session/subscribe", {
          sessionId: nativeSessionId,
          deliveryKind: "desktop-continuous",
          includeSnapshot: false,
        });
      } catch {
        // subscribe failed: partial session must be closed too.
        await client.request("session/close", { sessionId: nativeSessionId }).catch(() => undefined);
        this.sinks.delete(nativeSessionId);
        throw new Error("session/subscribe failed; native session closed");
      }
      // MCP readiness is required before the first turn: poll mcp/list until
      // the bridge server reports connected (bounded, fail-closed).
      try {
        await this.waitForMcpReady(input.workspace, [mcpServer], 15_000);
        const observed = bridge.observedToolCatalog;
        if (observed !== undefined) this.options.onObservedToolCatalog?.(nativeSessionId, observed);
      } catch (readinessError) {
        // Partial creation: the native session exists but is unusable.
        await client.request("session/close", { sessionId: nativeSessionId }).catch(() => undefined);
        this.sinks.delete(nativeSessionId);
        this.bridgeServers.delete(nativeSessionId);
        throw readinessError;
      }
      return { nativeSessionId, snapshot: result };
    } catch (error) {
      await bridge.close().catch(() => undefined);
      if (lateNativeId !== undefined) {
        this.sinks.delete(lateNativeId);
        this.bridgeServers.delete(lateNativeId);
      }
      throw error instanceof Error ? new Error(redact(error.message, this.token)) : error;
    }
  }

  private async waitForMcpReady(workspace: WorkspaceRef, mcpServers: Array<Record<string, unknown>>, timeoutMs: number): Promise<void> {
    // Readiness has two halves:
    // 1. ZCode's MCP pool knows the server as connected (mcp/list). Its
    //    toolCount is a cached pool snapshot that can lag and then freeze, so
    //    it gates but does not prove the catalog.
    // 2. The bridge catalog is non-empty (tools/list over the session's own
    //    HTTP endpoint), which is what `session/create` already handed over.
    // Fail closed when either half never lands.
    const client = this.requireClient();
    const deadline = Date.now() + timeoutMs;
    let lastStatus = "";
    let sawConnected = false;
    while (Date.now() < deadline) {
      const result = await client.request<{ statuses: Record<string, { status: string; toolCount: number }> }>("mcp/list", {
        workspace: { workspacePath: workspace.workspacePath, workspaceKey: workspace.workspaceKey },
        mcpServers,
        mode: "connect",
      });
      const entry = result.statuses?.[BRIDGE_MCP_SERVER_NAME];
      lastStatus = entry?.status ?? "unknown";
      if (lastStatus === "connected") sawConnected = true;
      if (sawConnected && (await this.probeBridgeCatalog(mcpServers))) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`MCP bridge did not become ready (last status: ${lastStatus})`);
  }

  /** Probe the session bridge's tools/list; true when it answers (any count).
   *
   * An empty catalog is a valid state (utility sessions offer no tools), so
   * readiness must not require >0 tools: it requires the bridge to answer.
   */
  private async probeBridgeCatalog(mcpServers: Array<Record<string, unknown>>): Promise<boolean> {
    const server = mcpServers.find((entry) => entry.name === BRIDGE_MCP_SERVER_NAME);
    const envList = server?.env;
    if (!Array.isArray(envList)) return false;
    const env = new Map<string, string>();
    for (const item of envList) {
      if (typeof item === "object" && item !== null && "name" in item && "value" in item) {
        env.set(String(item.name), String(item.value));
      }
    }
    const url = env.get("ZCODE_BRIDGE_URL");
    const token = env.get("ZCODE_BRIDGE_TOKEN");
    if (url === undefined || token === undefined) return false;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { opencodeReadinessProbe: true } }),
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { result?: { tools?: Array<unknown> } };
      return Array.isArray(body.result?.tools);
    } catch {
      return false;
    }
  }

  /** List MCP servers (fails closed when the call errors). */
  async listMcp(workspace: WorkspaceRef, mcpServers: Array<Record<string, unknown>>): Promise<McpListResult> {
    await this.ensureStarted();
    const result = await this.requireClient().request<{ statuses: Record<string, { status: string; toolCount: number }> }>("mcp/list", {
      workspace: { workspacePath: workspace.workspacePath, workspaceKey: workspace.workspaceKey },
      mcpServers,
      mode: "connect",
    });
    return { statuses: result.statuses ?? {} };
  }

  async send(sessionId: string, content: string, modelSelection: { providerId: string; modelId: string; reasoningLevel?: string }): Promise<void> {
    await this.ensureStarted();
    await this.requireClient().request("session/send", {
      sessionId,
      content,
      modelSelection: {
        providerId: modelSelection.providerId,
        modelId: modelSelection.modelId,
        options: { reasoningLevel: modelSelection.reasoningLevel ?? "high" },
      },
    });
  }

  async stop(sessionId: string): Promise<void> {
    await this.ensureStarted();
    await this.requireClient().request("session/stop", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (this.client !== null) {
      await this.requireClient().request("session/close", { sessionId }).catch(() => undefined);
    }
    const bridge = this.bridgeServers.get(sessionId);
    if (bridge !== undefined) {
      await bridge.close().catch(() => undefined);
      this.bridgeServers.delete(sessionId);
    }
    this.sinks.delete(sessionId);
  }

  async usage(sessionId: string): Promise<UsageResult | undefined> {
    if (this.client === null) return undefined;
    try {
      const result = await this.requireClient().request<Record<string, unknown>>("session/usage", { sessionId });
      const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
      const inputTokens = num(result.inputTokens);
      const outputTokens = num(result.outputTokens);
      if (inputTokens === undefined && outputTokens === undefined) return undefined;
      return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        reasoningTokens: num(result.reasoningTokens) ?? 0,
        cacheReadTokens: num(result.cacheReadTokens) ?? 0,
        cacheWriteTokens: num(result.cacheCreationTokens) ?? 0,
      };
    } catch {
      return undefined;
    }
  }

  /** Test hook: current snapshot directory path (null when not running). */
  get snapshotDirForTest(): string | null {
    return this.snapshotDir;
  }

  bridgeForTest(nativeSessionId: string): { bindTraceIdentity?: (identity: { nativeSessionId?: string; nativeTurnId?: () => string | undefined; sendCount?: () => number | undefined }) => void } | undefined {
    return this.bridgeServers.get(nativeSessionId) as never;
  }

  get startedForTest(): boolean {
    return this.child !== null || this.client !== null;
  }

  /** Await the child's exit before its snapshot directory is removed. */
  private exitPromise: Promise<number | null> | null = null;

  /** Exit promise for the current child (awaited by close()). */
  private awaitChildExit(): Promise<void> {
    if (this.exitPromise !== null) {
      return (this.exitPromise ?? Promise.resolve(null)).then(() => undefined).catch(() => undefined);
    }
    return Promise.resolve();
  }

  /** Releases the host and removes the verified snapshot directory. */
  private async removeSnapshot(): Promise<void> {
    if (this.snapshotDir !== null) {
      await rm(this.snapshotDir, { recursive: true, force: true }).catch(() => undefined);
      this.snapshotDir = null;
    }
  }

  /** Fail closed when any session is active; callers must not spin the app-server silently. */
  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    if (this.closed) return;
    this.closed = true;
    this.startupController?.abort();
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  private async finishClose(): Promise<void> {
    // Kill the child and await its exit before removing the snapshot bytes
    // it is executing from. A bounded grace window gates SIGKILL so a
    // SIGTERM-ignoring child cannot be awaited forever.
    if (this.child !== null) {
      const child = this.child;
      child.kill("SIGTERM");
      const exited = await Promise.race([
        this.awaitChildExit(),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await this.awaitChildExit();
      }
      void exited;
    }
    this.client?.failAll(new Error("zcode host closed"));
    const pendingStartup = this.startPromise;
    if (pendingStartup !== null) await pendingStartup.catch(() => undefined);
    if (this.child !== null) {
      const child = this.child;
      child.kill("SIGTERM");
      await Promise.race([
        this.awaitChildExit(),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await this.awaitChildExit();
      }
    }
    for (const bridge of this.bridgeServers.values()) {
      await bridge.close().catch(() => undefined);
    }
    this.bridgeServers.clear();
    this.sinks.clear();
    this.client?.failAll(new Error("zcode host closed"));
    this.client = null;
    await this.removeSnapshot();
    const child = this.child;
    this.child = null;
    this.token = "";
    if (child !== null) {
      child.stdin.end();
      child.kill();
    }
  }
}
