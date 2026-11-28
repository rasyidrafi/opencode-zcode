/**
 * The registry owns every live session and the host adapter that serves them.
 *
 * OpenCode owns the agent loop: each `doStream` call is one step. A step ends
 * when ZCode parks on a tool call (the bridge emits a `tool-call` part and the
 * step finishes with `tool-calls`); OpenCode executes the tool and calls
 * `doStream` again with the result, which resolves the parked call and lets
 * ZCode continue.
 */

import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import type { HarnessEvent, HarnessToolResult, ToolDefinition } from "./events.js";
import { ZCodeHost, type ZCodeHostOptions } from "./host.js";
import { SessionBridge } from "./adapter.js";
import { StreamConverter } from "./convert.js";
import { ZCodeSession, type SessionInfo } from "./session.js";
import { redactText, type SafeTraceRecord } from "./protocol.js";

/**
 * Native send counter lives beside ZCodeSession.send(), the production
 * boundary that issues session/send. It stores only a number, never text,
 * and is exposed to the language model only for test-conditional terminal
 * metadata. Actual OpenCode runtime send accounting remains live evidence.
 */
const nativeSendCounters = new WeakMap<object, number>();

function nativeSendCounterValue(session: object): number {
  return nativeSendCounters.get(session) ?? 0;
}

function nativeSendCounterSet(session: object, value: number): void {
  nativeSendCounters.set(session, value);
}

export type { ToolDefinition };

export interface SessionStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  [key: string]: number | undefined;
}

/** Terminal error text is another redaction boundary (exact secrets). */
export function redactTerminal(message: string): string {
  return redactText(message);
}

/** Convert flat usage counters to the AI SDK v3 usage shape. */
export function toAIUsage(usage: Usage): LanguageModelV3Usage {
  const total = usage.inputTokens;
  const read = usage.cachedInputTokens;
  const write = usage.cacheWriteTokens;
  const output = usage.outputTokens;
  const reasoning = usage.reasoningTokens;
  return {
    inputTokens: {
      total,
      noCache: total === undefined ? undefined : Math.max(0, total - (read ?? 0) - (write ?? 0)),
      cacheRead: read,
      cacheWrite: write,
    },
    outputTokens: {
      total: output,
      text: output === undefined ? undefined : reasoning === undefined ? output : Math.max(0, output - reasoning),
      reasoning,
    },
  };
}

export class LiveSession {
  readonly openCodeSessionId: string;
  readonly native: ZCodeSession;
  private readonly converter = new StreamConverter();
  private controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | null = null;
  private queue: LanguageModelV3StreamPart[] = [];
  private turnActive = false;
  private stepAborted = false;
  private stepEnded = false;
  private lastPromptLength = 0;
  promptSnapshot: string[] | null = null;
  private parkTimer: ReturnType<typeof setTimeout> | null = null;
  /** Owner of the current step: only this controller may finish it. */
  private stepOwner: object | null = null;
  /** Tool calls that landed after their step already ended. */
  private missedToolCalls: LanguageModelV3StreamPart[] = [];
  private closed = false;
  private stepUsage: Usage = {};
  private terminalError: Error | null = null;
  private preamble = "";
  private preambleSent = false;
  private fresh = true;
  private fullSeed = false;
  private activeNativeTurnId: string | undefined;
  private readonly terminalNativeTurnIds = new Set<string>();
  private interruptionPromise: Promise<void> | null = null;
  private nativeProviderToolCount: number | undefined;
  private readonly observedCatalogNames = new Set<string>();
  private catalogWaiters = new Set<() => void>();
  private lastListedCatalog: ToolDefinition[] | undefined;

  get isFresh(): boolean {
    return this.fresh;
  }

  markSeen(): void {
    this.fresh = false;
  }

  requestFullSeed(): void {
    this.fullSeed = true;
  }

  takeFullSeed(): boolean {
    const value = this.fullSeed;
    this.fullSeed = false;
    return value;
  }

  prependPreamble(preamble: string): boolean {
    if (preamble.length === 0) return false;
    if (this.preambleSent && this.preamble === preamble) return false;
    this.preamble = preamble;
    this.preambleSent = true;
    return true;
  }

  constructor(
    openCodeSessionId: string,
    native: ZCodeSession,
    readonly bridge: SessionBridge,
  ) {
    this.openCodeSessionId = openCodeSessionId;
    this.native = native;
    this.frozenCatalog = [...bridge.listTools()];
    void this.pump();
  }

  /** The exact catalog the native session was created with. */
  private frozenCatalog: ToolDefinition[] = [];

  private owningTurnToken: object | null = null;

  /** Claim turn ownership atomically (a second claim is rejected). */
  reserveTurnFor(token: object): void {
    if (this.owningTurnToken !== null && this.owningTurnToken !== token) {
      throw new Error("ZCode mid-turn input is not supported; turn already owned");
    }
    this.owningTurnToken = token;
  }

  /** Release turn ownership if it belongs to this token. */
  releaseTurnFor(token: object): void {
    if (this.owningTurnToken === token) {
      this.owningTurnToken = null;
    }
  }

  ownsTurnFor(token: object): boolean {
    return this.owningTurnToken === token;
  }

  releaseAbortedTurn(token: object): void {
    this.releaseTurnFor(token);
    this.turnActive = false;
  }

  /** Run the step-completion hook once for the controller that owns it. */
  private completeStep(controller: object): void {
    if (this.stepOwner !== controller) return;
    const complete = this.onStepComplete;
    this.onStepComplete = null;
    complete?.(controller);
  }

  /** Called on transport death so the registry can drop the session. */
  hostTeardown?: () => void;

  /**
   * Test-only safe-trace hook. This intentionally records only session and
   * turn identifiers, send counts, errors’ safe shape, and turn boundaries;
   * it never receives prompts, tool arguments/results, headers, or tokens.
   */
  nativeTrace?: (record: SafeTraceRecord) => void;
  nativeTurnId?: string;
  sendIncrement?: () => void;

  /** True when this session was created by the owning turn (not cache-hit). */
  createdHere = false;

  /** Owned by doStream: invoked exactly once when this step completes. */
  onStepComplete: ((controller: object) => void) | null = null;

  frozenCatalogSnapshot(): readonly ToolDefinition[] {
    return this.frozenCatalog;
  }

  get promptLength(): number {
    return this.lastPromptLength;
  }

  set promptLength(value: number) {
    this.lastPromptLength = value;
  }

  get hasActiveTurn(): boolean {
    return this.turnActive;
  }

  get ownsTurn(): boolean {
    return this.owningTurnToken !== null;
  }

  get isInterrupting(): boolean {
    return this.interruptionPromise !== null;
  }

  get isRetired(): boolean {
    return this.closed;
  }

  recordProviderToolCount(count: number): void {
    this.nativeProviderToolCount = count;
  }

  get providerToolCount(): number | undefined {
    return this.nativeProviderToolCount;
  }

  recordListedCatalog(tools: ReadonlyArray<ToolDefinition>): void {
    this.lastListedCatalog = [...tools];
    this.observedCatalogNames.clear();
    for (const tool of tools) this.observedCatalogNames.add(tool.name);
    for (const wake of [...this.catalogWaiters]) wake();
  }

  async waitForListedCatalog(timeoutMs = 30_000): Promise<readonly ToolDefinition[]> {
    if (this.lastListedCatalog !== undefined) return this.lastListedCatalog;
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.catalogWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(() => {
        this.catalogWaiters.delete(finish);
        reject(new Error("timed out waiting for native tools/list catalog"));
      }, timeoutMs);
      timer.unref?.();
      this.catalogWaiters.add(finish);
      if (this.lastListedCatalog !== undefined) finish();
    });
    if (this.lastListedCatalog === undefined) throw new Error("native tools/list catalog was not observed");
    return this.lastListedCatalog;
  }

  async waitForNativeToolList(timeoutMs = 30_000): Promise<readonly string[]> {
    const tools = await this.waitForListedCatalog(timeoutMs);
    return tools.map((tool) => tool.name);
  }

  /** Reserve turn ownership while this stream is active. */
  reserveTurn(): void {
    this.turnActive = true;
  }

  setActiveTurn(value: boolean): void {
    this.turnActive = value;
  }

  /** Total successful native `session/send` calls for this live session. */
  get nativeSendCount(): number {
    return nativeSendCounterValue(this);
  }

  private async pump(): Promise<void> {
    try {
      for await (const event of this.native.subscribe()) {
        if (this.closed) return;
        if (this.interruptionPromise !== null && event.type !== "session.closed") continue;
        if (event.type === "session.closed") {
          this.setActiveTurn(false);
          this.bridge.closeAdmission(new Error("Transport closed"));
          this.terminalError = new Error("Transport closed");
          this.endStep("stop");
          this.hostTeardown?.();
          return;
        }
        if (event.type === "model.catalog") this.recordProviderToolCount(event.toolCount);
        if (event.type === "turn.terminal") {
          this.nativeTrace?.({
            zone: "registry",
            kind: "native-turn",
            nativeTurnId: event.turnId,
            nativeSessionId: this.native.nativeSessionId,
            sendCount: nativeSendCounterValue(this),
            turnBoundary: "terminal",
          });
        }
        if (event.type === "turn.started") {
          this.activeNativeTurnId = event.turnId;
          this.nativeTurnId = event.turnId;
        }
        for (const part of this.converter.convert(event)) this.enqueue(part);
        if (event.type === "turn.terminal") {
          const turnId = event.turnId;
          if (
            turnId !== undefined &&
            (this.terminalNativeTurnIds.has(turnId) ||
              (this.activeNativeTurnId !== undefined && turnId !== this.activeNativeTurnId))
          ) {
            continue;
          }
          if (turnId !== undefined) {
            this.terminalNativeTurnIds.add(turnId);
            if (this.terminalNativeTurnIds.size > 256) {
              const oldest = this.terminalNativeTurnIds.values().next().value;
              if (oldest !== undefined) this.terminalNativeTurnIds.delete(oldest);
            }
          }
          this.activeNativeTurnId = undefined;
          this.setActiveTurn(false);
          if (event.status === "failed") {
            this.terminalError = new Error(redactTerminal(event.failure?.message ?? "ZCode turn failed"));
          }
          this.mergeUsage(event.tokenUsage as Usage | undefined);
          if (this.bridge.pendingCount() > 0) {
            this.bridge.clearPending(new Error("Turn ended before the tool result arrived"));
          }
          this.endStep("stop");
        }
      }
    } catch {
      // The session stream ended; nothing to pump.
    }
  }

  private mergeUsage(usage: Usage | undefined): void {
    if (!usage) return;
    for (const [key, value] of Object.entries(usage)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        this.stepUsage[key] = (this.stepUsage[key] ?? 0) + value;
      }
    }
  }

  private enqueue(part: LanguageModelV3StreamPart): void {
    if (this.controller) {
      try {
        this.controller.enqueue(part);
        return;
      } catch {
        // The controller closed between the check and the enqueue.
      }
    }
    if (this.queue.length < 10_000) this.queue.push(part);
  }

  attach(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>): void {
    // A new step supersedes any pending park: cancel the timer and take
    // ownership so a delayed timer cannot strand the next step.
    if (this.parkTimer) {
      clearTimeout(this.parkTimer);
      this.parkTimer = null;
    }
    this.stepOwner = controller;
    this.controller = controller;
    const hadMissed = this.missedToolCalls.length > 0;
    if (!hadMissed) {
      this.stepEnded = false;
    }
    // Deliver late tool calls now, parked as a tool-calls finish so OpenCode
    // still executes them and a continuation follows. The missed calls and
    // their single finish are flushed from the same queue the normal path
    // uses, so the stranded-next-step case ends here and the queue loop
    // below must not re-finish.
    if (this.missedToolCalls.length > 0) {
      const missed = this.missedToolCalls;
      this.missedToolCalls = [];
      for (const part of missed) this.enqueue(part);
      const usage = this.stepUsage;
      this.stepUsage = {};
      this.enqueue({
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: toAIUsage(usage),
      });
      this.stepEnded = true;
    }
    const queue = this.queue;
    this.queue = [];
    let finished = false;
    for (const part of queue) {
      try {
        controller.enqueue(part);
      } catch {
        this.controller = null;
        return;
      }
      if (part.type === "finish") finished = true;
    }
    if (finished || this.stepEnded) {
      this.stepEnded = true;
      this.completeStep(controller);
      try {
        controller.close();
      } catch {
        // Already closed.
      }
      this.controller = null;
      return;
    }
    // A pre-attach call schedules on emit but attach cancels the timer;
    // re-arm it so queued calls still finish the consumer.
    const hasToolCall = queue.some((part) => part.type === "tool-call");
    if (hasToolCall) {
      this.schedulePark();
    }
    if (!finished && this.turnActive) return;
    this.controller = null;
    if (!finished) {
      const usage = this.stepUsage;
      this.stepUsage = {};
      const error = this.terminalError;
      this.terminalError = null;
      try {
        if (error) controller.enqueue({ type: "error", error });
        controller.enqueue({
          type: "finish",
          finishReason: error ? { unified: "error", raw: "error" } : { unified: "stop", raw: "stop" },
          usage: toAIUsage(usage),
        });
      } catch {
        // Already closed.
      }
    }
    try {
      controller.close();
    } catch {
      // Already closed.
    }
    this.completeStep(controller);
  }

  detach(): void {
    this.controller = null;
  }

  async interrupt(): Promise<void> {
    if (this.interruptionPromise !== null) return this.interruptionPromise;
    if (!this.turnActive && this.bridge.pendingCount() === 0 && this.owningTurnToken === null) return;
    const shouldStop = this.turnActive || this.bridge.pendingCount() > 0;
    const interruptedTurnId = this.activeNativeTurnId;
    this.bridge.closeAdmission(new Error("Turn interrupted"));
    this.interruptionPromise = Promise.resolve().then(async () => {
      this.setActiveTurn(false);
      this.stepAborted = true;
      this.queue = [];
      if (interruptedTurnId !== undefined) {
        this.terminalNativeTurnIds.add(interruptedTurnId);
      }
      // Close this provider step immediately, but retain its turn reservation
      // until stop is acknowledged and the native session has been retired.
      this.endStep("stop");
      if (shouldStop) {
        try {
          await this.native.interrupt();
        } catch {
          // Retiring the native session below still prevents stale events.
        }
      }
      try {
        await this.native.close();
      } catch {
        // Even if close RPC fails, forget the unusable native session.
      } finally {
        this.hostTeardown?.();
        this.owningTurnToken = null;
        this.interruptionPromise = null;
      }
    });
    return this.interruptionPromise;
  }

  emitToolCall(call: { toolCallId: string; toolName: string; input: unknown }): void {
    const part: LanguageModelV3StreamPart = {
      type: "tool-call",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: typeof call.input === "string" ? call.input : JSON.stringify(call.input),
    };
    this.nativeTrace?.({
      zone: "registry",
      kind: "sdk-tool-call",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      nativeSessionId: this.native.nativeSessionId,
      nativeTurnId: this.nativeTurnId,
      sendCount: nativeSendCounterValue(this),
    });
    if (this.stepEnded) {
      // Missed calls must not also be enqueued (that would deliver them
      // twice): they go only to the missed list for the next attach.
      this.missedToolCalls.push(part);
    } else {
      this.enqueue(part);
    }
    this.schedulePark();
  }

  private schedulePark(): void {
    if (this.parkTimer) clearTimeout(this.parkTimer);
    // The park timer may fire after this step was already ended (e.g. a
    // parallel call landed right at the boundary). Ownership is checked in
    // endStep so a stale timer cannot end the next step.
    const owner = this.stepOwner;
    this.parkTimer = setTimeout(() => {
      this.parkTimer = null;
      if (owner !== null && this.stepOwner === owner) {
        this.endStep("tool-calls");
      }
    }, 50);
    this.parkTimer.unref?.();
  }

  endStep(finishReason: "stop" | "tool-calls"): void {
    if (this.stepEnded) return;
    this.stepEnded = true;
    const owner = this.controller;
    if (owner !== null) this.completeStep(owner);
    if (this.parkTimer) {
      clearTimeout(this.parkTimer);
      this.parkTimer = null;
    }
    const controller = this.controller;
    if (this.stepAborted) {
      this.stepAborted = false;
      this.controller = null;
      // The AI SDK expects a finish part to end the stream; just closing
      // would strand the reader. Enqueue a finish, then close.
      const usage = this.stepUsage;
      this.stepUsage = {};
      try {
        controller?.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: toAIUsage(usage),
        });
      } catch {
        // Controller may already be closed.
      }
      if (controller) {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
      this.completeStep(controller!);
      return;
    }
    for (const part of this.converter.closeBlocks()) this.enqueue(part);
    const usage = this.stepUsage;
    this.stepUsage = {};
    const error = this.terminalError;
    this.terminalError = null;
    if (error) this.enqueue({ type: "error", error });
    this.enqueue({
      type: "finish",
      finishReason: error
        ? { unified: "error", raw: "error" }
        : finishReason === "tool-calls"
        ? { unified: "tool-calls", raw: "tool_use" }
        : { unified: "stop", raw: "stop" },
      usage: toAIUsage(usage),
    });
    this.controller = null;
    if (controller) {
      try {
        controller.close();
      } catch {
        // Already closed.
      }
    }
  }

  resolvePending(toolCallId: string, result: HarnessToolResult): boolean {
    return this.bridge.resolvePending(toolCallId, result);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.bridge.closeAdmission(new Error("Session closed"));
    this.terminalError = new Error("Session closed");
    this.endStep("stop");
    if (this.stepOwner !== null) this.completeStep(this.stepOwner);
    this.owningTurnToken = null;
    await this.native.close();
  }
}

function sameCatalog(a: readonly ToolDefinition[], b: readonly ToolDefinition[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...a].sort((x, y) => x.name.localeCompare(y.name));
  const sortedB = [...b].sort((x, y) => x.name.localeCompare(y.name));
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i].name !== sortedB[i].name) return false;
    if (JSON.stringify(sorted[i]) !== JSON.stringify(sortedB[i])) return false;
  }
  return true;
}

export class ZCodeSessionRegistry {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly host: ZCodeHost;
  private readonly store: SessionStore | undefined;
  private tools: ToolDefinition[] = [];
  private toolSeq = 0;
  private readonly inflight = new Map<string, Promise<LiveSession>>();
  private readonly freshInflight = new Set<string>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly leases = new Map<symbol, { sessionId: string; live: LiveSession; createdHere: boolean; turnToken?: object }>();
  private readonly leaseState = new Map<LiveSession, { count: number; abandoned: boolean; adopted: boolean }>();

  constructor(hostOptions: ZCodeHostOptions = {}, store?: SessionStore, host?: ZCodeHost) {
    // Trace linkage: host bridge records must reach nativeTraceSink even
    // though the host was constructed before the sink was set (plugin sets
    // it after construction). Wrap host onTrace to read sink at call time.
    const priorTrace = hostOptions.onTrace;
    this.host = host ?? new ZCodeHost({
      ...hostOptions,
      onTrace: (record) => {
        priorTrace?.(record);
        this.nativeTraceSink?.(record);
      },
    });
    this.store = store;
  }

  setTools(tools: readonly ToolDefinition[]): void {
    this.tools = [...tools];
  }

  /** Off-by-default sink for the safe trace contract. */
  nativeTraceSink: ((record: SafeTraceRecord) => void) | null = null;
  /** Test-only dispatch point; never carries prompt/tool payload data. */
  get nativeTrace(): ((record: SafeTraceRecord) => void) | undefined {
    return this.nativeTraceSink ?? undefined;
  }

  get hostInstance(): ZCodeHost {
    return this.host;
  }

  async getLeased(
    openCodeSessionId: string,
    cwd: string,
    resumeFrom?: string,
    model?: string,
    tools?: readonly ToolDefinition[],
    forceFresh = false,
    turnToken?: object,
  ): Promise<{ live: LiveSession; createdHere: boolean; lease: symbol }> {
    return this.withSessionLock(openCodeSessionId, async () => {
      const before = this.sessions.get(openCodeSessionId);
      if (before?.isInterrupting) {
        throw new Error("ZCode turn interruption is still awaiting native stop confirmation");
      }
      const result = await this.getLocked(openCodeSessionId, cwd, resumeFrom, model, tools, forceFresh, turnToken);
      const live = result.live;
      const createdHere = result.createdHere && (live !== before || forceFresh);
      if (turnToken !== undefined) {
        if (live !== before && before !== undefined && before.ownsTurn) {
          throw new Error("cannot replace a session with an active turn");
        }
        live.reserveTurnFor(turnToken);
      }
      const lease = Symbol("zcode-session-lease");
      this.leases.set(lease, { sessionId: openCodeSessionId, live, createdHere, turnToken });
      const state = this.leaseState.get(live) ?? { count: 0, abandoned: false, adopted: false };
      state.count += 1;
      this.leaseState.set(live, state);
      return { live, createdHere, lease };
    });
  }

  async get(
    openCodeSessionId: string,
    cwd: string,
    resumeFrom?: string,
    model?: string,
    tools?: readonly ToolDefinition[],
    forceFresh = false,
  ): Promise<LiveSession> {
    return this.withSessionLock(openCodeSessionId, async () =>
      (await this.getLocked(openCodeSessionId, cwd, resumeFrom, model, tools, forceFresh)).live,
    );
  }

  /** Claim the acquired session under the same per-ID lock; no await gap. */
  async claimTurnFor(sessionId: string, live: LiveSession, token: object): Promise<void> {
    await this.withSessionLock(sessionId, async () => {
      if (this.sessions.get(sessionId) !== live) throw new Error("session was replaced before turn claim");
      live.reserveTurnFor(token);
    });
  }

  /** Serialize session acquisition, release, and turn ownership by ID. */
  private async withSessionLock<T>(key: string, operation: () => Promise<T>, duringShutdown = false): Promise<T> {
    if (this.shuttingDown && !duringShutdown) throw new Error("registry is shutting down");
    const prior = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prior.then(() => gate);
    this.locks.set(key, chain);
    await prior;
    try {
      if (this.shuttingDown && !duringShutdown) throw new Error("registry is shutting down");
      return await operation();
    } finally {
      if (this.locks.get(key) === chain) {
        this.locks.delete(key);
      }
      release();
    }
  }

  private async getLocked(
    openCodeSessionId: string,
    cwd: string,
    resumeFrom?: string,
    model?: string,
    tools?: readonly ToolDefinition[],
    forceFresh = false,
    turnToken?: object,
  ): Promise<{ live: LiveSession; createdHere: boolean }> {
    // Active-turn ownership: a catalog replacement while the turn is
    // running must not dispose the session mid-turn; it is rejected
    // instead of closing someone else's session.
    const openSession = this.sessions.get(openCodeSessionId);
    if (openSession !== undefined && (openSession.hasActiveTurn || openSession.ownsTurn) && tools !== undefined) {
      const replacingOwned = forceFresh && !openSession.hasActiveTurn && turnToken !== undefined && openSession.ownsTurnFor(turnToken);
      const wantsNew = (forceFresh && !replacingOwned) || !sameCatalog(openSession.frozenCatalogSnapshot(), tools);
      if (wantsNew) {
        throw new Error("catalog replacement rejected while the session has an active turn");
      }
      if (replacingOwned) openSession.releaseTurnFor(turnToken!);
    }
    const existing = this.sessions.get(openCodeSessionId);
    if (existing && existing.native.info.status !== "stopped" && !forceFresh) {
      if (tools !== undefined) {
        // Exact catalog changes require recreate/reseed: the native session
        // was created with the old allowlist, so swapping the catalog
        // underneath it would silently diverge from what ZCode enforces.
        if (!sameCatalog(existing.bridge.listTools(), tools)) {
          this.sessions.delete(openCodeSessionId);
          await existing.close();
          return { live: await this.open(openCodeSessionId, cwd, resumeFrom, model, tools, true), createdHere: true };
        }
      }
      return { live: existing, createdHere: false };
    }
    if (existing?.isInterrupting) {
      throw new Error("ZCode turn interruption is still awaiting native stop confirmation");
    }
    if (existing !== undefined && existing.ownsTurn) {
      throw new Error("cannot replace a session with an active turn");
    }
    const task = (async () => {
      if (existing) {
        this.sessions.delete(openCodeSessionId);
        await existing.close();
      }
      return this.open(openCodeSessionId, cwd, resumeFrom, model, tools, forceFresh);
    })();
    this.inflight.set(openCodeSessionId, task);
    if (forceFresh) this.freshInflight.add(openCodeSessionId);
    try {
      const live = await task;
      // Guard map ownership: only the task that owns the entry may clear it.
      if (this.inflight.get(openCodeSessionId) === task) {
        this.inflight.delete(openCodeSessionId);
      }
      return { live, createdHere: live.createdHere === true };
    } finally {
      if (this.inflight.get(openCodeSessionId) === task) {
        this.inflight.delete(openCodeSessionId);
      }
      this.freshInflight.delete(openCodeSessionId);
    }
  }

  /** Settle one acquisition; only abandoned, unadopted creators can close. */
  async releaseLeased(lease: symbol, abandon = false): Promise<void> {
    const acquisition = this.leases.get(lease);
    if (acquisition === undefined) return;
    await this.withSessionLock(acquisition.sessionId, async () => {
      const current = this.leases.get(lease);
      if (current === undefined) return;
      const state = this.leaseState.get(current.live);
      this.leases.delete(lease);
      if (abandon && current.turnToken !== undefined) current.live.releaseAbortedTurn(current.turnToken);
      // Session turn reservation is released by the stream completion hook;
      // acquisition release alone does not end a live provider turn.
      if (state === undefined) return;
      state.count -= 1;
      state.abandoned ||= abandon && current.createdHere;
      state.adopted ||= !abandon;
      if (state.count > 0) return;
      this.leaseState.delete(current.live);
      if (state.abandoned && !state.adopted && this.sessions.get(current.sessionId) === current.live) {
        if (current.live.isInterrupting) {
          current.live.hostTeardown = () => {
            if (this.sessions.get(current.sessionId) === current.live) this.sessions.delete(current.sessionId);
          };
          return;
        }
        this.sessions.delete(current.sessionId);
        await current.live.close();
      }
    }, true);
  }

  private async open(
    openCodeSessionId: string,
    cwd: string,
    resumeFrom?: string,
    model?: string,
    tools?: readonly ToolDefinition[],
    forceFresh = false,
    turnToken?: object,
  ): Promise<LiveSession> {
    const own = forceFresh ? undefined : await this.store?.get(openCodeSessionId);
    const seedFull = own === undefined && resumeFrom !== undefined;
    const catalog = tools ?? this.tools;
    const bridge = new SessionBridge(() => `zcode_tool_${++this.toolSeq}`);
    bridge.setTools(catalog);
    let listedCatalog: ToolDefinition[] | undefined;
    bridge.onToolsListed = (listed) => {
      listedCatalog = [...listed];
    };
    const providerId = this.providerIdFor(model);
    const modelId = this.modelIdFor(model);
    const created = await this.host.createSession({
      sessionId: `opencode-${openCodeSessionId}`,
      workspace: { workspacePath: cwd, workspaceKey: openCodeSessionId },
      model: { providerId, modelId },
      toolBridge: bridge,
      tools: catalog,
    });
    const session = new ZCodeSession(this.host, created.nativeSessionId, modelId);
    this.host.registerSink(created.nativeSessionId, {
      handleEvent: (event: HarnessEvent) => session.handleHarnessEvent(event),
      handleNotification: () => undefined,
    });
    const live = new LiveSession(openCodeSessionId, session, bridge);
    live.nativeTrace = (record) => this.nativeTraceSink?.(record);
    live.sendIncrement = () => nativeSendCounterSet(live, nativeSendCounterValue(live) + 1);
    live.native.onSendComplete = () => {
      live.sendIncrement?.();
      live.nativeTrace?.({
        zone: "registry",
        kind: "native-send",
        nativeSessionId: created.nativeSessionId,
        nativeTurnId: live.nativeTurnId,
        sendCount: live.nativeSendCount,
        turnBoundary: "send",
      });
    };
    const bridgeWithTrace = this.host.bridgeForTest?.(created.nativeSessionId) as
      | { bindTraceIdentity?: (identity: { nativeSessionId?: string; nativeTurnId?: () => string | undefined; sendCount?: () => number | undefined }) => void }
      | undefined;
    bridgeWithTrace?.bindTraceIdentity?.({
      nativeSessionId: created.nativeSessionId,
      nativeTurnId: () => live.nativeTurnId,
      sendCount: () => live.nativeSendCount,
    });
    live.createdHere = true;
    bridge.setHandler((call) => live.emitToolCall(call));
    if (listedCatalog !== undefined) live.recordListedCatalog(listedCatalog);
    bridge.onToolsListed = (listed) => live.recordListedCatalog(listed);
    live.hostTeardown = () => {
      if (this.sessions.get(openCodeSessionId) === live) {
        this.sessions.delete(openCodeSessionId);
      }
    };
    if (seedFull || forceFresh) live.requestFullSeed();
    this.sessions.set(openCodeSessionId, live);
    if (this.store) {
      await this.store.set(openCodeSessionId, created.nativeSessionId).catch((error) => {
        console.warn("[opencode-zcode] failed to persist session mapping:", error);
      });
    }
    return live;
  }

  private providerIdFor(model?: string): string {
    if (model !== undefined && model.includes("/")) return model.split("/")[0];
    return "account:zai-start-plan";
  }

  private modelIdFor(model?: string): string {
    if (model === undefined) return "GLM-5.3-Flash";
    if (model.includes("/")) return model.split("/").slice(1).join("/");
    return model;
  }

  peek(openCodeSessionId: string): LiveSession | undefined {
    return this.sessions.get(openCodeSessionId);
  }

  leaseCountForTest(openCodeSessionId: string): number {
    let count = 0;
    for (const acquisition of this.leases.values()) {
      if (acquisition.sessionId === openCodeSessionId) count += 1;
    }
    return count;
  }

  leaseDetailsForTest(openCodeSessionId: string): string[] {
    return [...this.leases.values()].filter((item) => item.sessionId === openCodeSessionId).map((item) => `${item.live.native.nativeSessionId}:${item.createdHere}`);
  }

  async close(openCodeSessionId: string): Promise<void> {
    // Serialize disposal with acquisition: acquire the same per-ID lock so a
    // pending get() cannot race a close and open untracked sessions.
    const prior = this.locks.get(openCodeSessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prior.then(() => gate);
    this.locks.set(openCodeSessionId, chain);
    await prior;
    try {
      const live = this.sessions.get(openCodeSessionId);
      if (!live) return;
      this.sessions.delete(openCodeSessionId);
      await live.close();
    } finally {
      if (this.locks.get(openCodeSessionId) === chain) {
        this.locks.delete(openCodeSessionId);
      }
      release();
    }
  }

  private shuttingDown = false;

  async closeAll(): Promise<void> {
    // Shutdown barrier: drain pending acquisitions first so closeAll cannot
    // race a get() that is still creating a session.
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    await Promise.allSettled([...this.inflight.values()]);
    await Promise.allSettled([...this.locks.values()]);
    for (const [id, session] of this.sessions) {
      await this.withSessionLock(id, async () => {
        if (this.sessions.get(id) !== session) return;
        this.sessions.delete(id);
        await session.close();
      }, true);
    }
    await Promise.allSettled([...this.locks.values()]);
    this.leases.clear();
    this.leaseState.clear();
    this.sessions.clear();
    await this.host.close();
  }

  /** Reject or queue catalog replacements requested during shutdown. */
  private assertNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw new Error("registry is shutting down");
    }
  }
}
