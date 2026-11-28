import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import type { HarnessToolResult } from "./events.js";
import type { ZCodeSessionRegistry, ToolDefinition } from "./session-registry.js";
import { toAIUsage } from "./session-registry.js";
import { redactText, type SafeTraceRecord } from "./protocol.js";
import {
  allImages,
  fullConversationText,
  latestUserTurn,
  toolResultsByCallId,
  type ToolResult,
} from "./prompt.js";

export const PROVIDER_ID = "zcode";

export const HEADERS = {
  kind: "x-opencode-zcode-kind",
  session: "x-opencode-session-id",
  directory: "x-opencode-zcode-directory",
  forkSource: "x-opencode-zcode-fork-source",
} as const;

export const AGENT_OPTION = "zcodeAgent";
export const INSTRUCTIONS_OPTION = "zcodeInstructions";

/** Mirrors OpenCode's `SessionRequestKind`: only `primary` drives the live turn. */
export type RequestKind = "primary" | "compaction" | "title" | "generate";

function promptFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item) && !(item instanceof Uint8Array)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    }
    return item;
  });
}

/** Convert an AI SDK tool result into the harness bridge shape. */
export function toToolResult(result: ToolResult): HarnessToolResult {
  const output = result.output as Record<string, unknown> | undefined;
  let text = "";
  if (output && typeof output === "object") {
    if ((output.type === "text" || output.type === "error-text") && typeof output.value === "string") {
      text = output.value;
    } else if (output.type === "execution-denied") {
      text = typeof output.reason === "string" ? output.reason : "Tool execution was denied by the user.";
    } else if (output.type === "content" && Array.isArray(output.value)) {
      text = output.value
        .map((part) =>
          part && typeof part === "object" && (part as Record<string, unknown>).type === "text"
            ? String((part as Record<string, unknown>).text ?? "")
            : "",
        )
        .join("");
    } else if (output.type === "json" || output.type === "error-json") {
      text = JSON.stringify(output.value);
    } else {
      text = stringifyUnknown(output);
    }
  } else {
    text = stringifyUnknown(output);
  }
  // OpenCode permission denials arrive as `execution-denied` (AI SDK) or as
  // `error-text`/`error-json`; both map to `isError: true` so the parked MCP
  // response is an error as the reviewer requires.
  const isError =
    output?.type === "error-text" ||
    output?.type === "error-json" ||
    output?.type === "execution-denied" ||
    (typeof output?.type === "string" && /denied|permission/i.test(output.type)) ||
    (typeof output?.value === "string" && /permission denied/i.test(output.value));
  return { content: [{ type: "text", text }], isError };
}

/** Best-effort text for tool-result shapes the adapter does not model. */
function stringifyUnknown(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string") return json;
  } catch {
    // Fall through to String() below.
  }
  return String(value);
}

function functionTools(options: LanguageModelV3CallOptions): LanguageModelV3FunctionTool[] {
  return (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function");
}

export class ZCodeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3";
  readonly provider = PROVIDER_ID;
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private readonly settings: Record<string, unknown>,
    private readonly registry: ZCodeSessionRegistry,
    private readonly providerOptionKey = PROVIDER_ID,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("ZCode models only support streaming");
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // Abort wiring is armed first, before any startup/resolve/send work.
    // The get/send phases are bounded by abort: interrupt() races the
    // pending operation so an abort settles instead of waiting for a hung
    // startup, and the late-created session is closed so it is not orphaned.
    const abort = new AbortController();
    let interrupted = false;
    let liveRef: { interrupt: () => Promise<void>; close: () => Promise<void> } | null = null;
    const interrupt = () => {
      if (interrupted) return;
      interrupted = true;
      abort.abort();
      // Interrupt immediately; on a late-created session the post-await
      // interrupted check closes it, so neither path strands a session.
      void liveRef?.interrupt();
    };
    if (options.abortSignal?.aborted) interrupt();
    else options.abortSignal?.addEventListener("abort", interrupt);
    const disarm = () => {
      options.abortSignal?.removeEventListener("abort", interrupt);
    };
    if (interrupted) {
      disarm();
      throw new DOMException("Aborted", "AbortError");
    }
    const raceWithAbort = async <T>(operation: () => Promise<T>): Promise<T> => {
      const op = operation();
      let wake: (() => void) | null = null;
      const aborted = new Promise<never>((_, reject) => {
        wake = () => reject(new DOMException("Aborted", "AbortError"));
      });
      const onAbort = () => wake?.();
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        const winner = await Promise.race([op, aborted]);
        if (options.abortSignal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return winner;
      } finally {
        options.abortSignal?.removeEventListener("abort", onAbort);
      }
    };
    const headers = options.headers ?? {};
    const kind = (headers[HEADERS.kind] as RequestKind | undefined) ?? "primary";
    const sessionID = headers[HEADERS.session];
    const directory = headers[HEADERS.directory] ?? process.cwd();
    const forkSource = headers[HEADERS.forkSource];

    const tools = functionTools(options);
    const toolDefs: ToolDefinition[] = tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }));
    const toolChoice = options.toolChoice as { type?: string; toolName?: string } | undefined;
    if (toolChoice !== undefined && toolChoice.type !== "auto" && toolChoice.type !== "none") {
      // True-forced tool use cannot be expressed to the app-server; fail
      // closed rather than silently producing steps without the forced tool.
      throw new Error(`toolChoice ${JSON.stringify(options.toolChoice)} is not supported by the ZCode provider`);
    }
    // toolChoice "none" must make the effective catalog empty even though
    // OpenCode still passes the tool list in the call options.
    const noTools = toolChoice?.type === "none";
    const effectiveTools = noTools ? [] : toolDefs;
    this.registry.setTools(effectiveTools);
    if (kind !== "primary") {
      // Utility turns (title/compaction/generate) are tool-free: the summary
      // prompt must not perform work, so no catalog is offered.
      return this.runUtility(kind, options, directory, []);
    }
    if (typeof sessionID !== "string" || sessionID.length === 0) {
      throw new Error("ZCode model request is missing the session header");
    }

    // A lease records ownership under the registry's per-session lock. An
    // aborted creator is abandoned only after every concurrent waiter has
    // either adopted or abandoned the same session.
    const turnToken = {};
    let lease: symbol | null = null;
    const releaseLease = async (abandon: boolean) => {
      if (lease === null) return;
      const held = lease;
      lease = null;
      await this.registry.releaseLeased(held, abandon);
    };
    const releaseLateLease = (result: { lease: symbol }, abandon: boolean) => {
      void this.registry.releaseLeased(result.lease, abandon);
    };
    const acquireLeasedSession = async (forceFresh: boolean) => {
      const pending = this.registry.getLeased(sessionID, directory, forkSource, this.modelId, effectiveTools, forceFresh, turnToken);
      const session = pending.then((result) => {
        if (interrupted) {
          void this.registry.releaseLeased(result.lease, true);
          throw new DOMException("Aborted", "AbortError");
        }
        lease = result.lease;
        liveRef = result.live;
        return result.live;
      });
      try {
        return await raceWithAbort(() => session);
      } catch (error) {
        void pending.then((result) => releaseLateLease(result, true)).catch(() => undefined);
        throw error;
      }
    };
    let live: import("./session-registry.js").LiveSession;
    live = await acquireLeasedSession(false);
    if (interrupted) {
      if (lease !== null) await this.registry.releaseLeased(lease, true);
      throw new DOMException("Aborted", "AbortError");
    }
    let reseed = false;
    const snapshot = options.prompt.map(promptFingerprint);
    const changedPrefix =
      live.promptSnapshot !== null && live.promptSnapshot.some((message, index) => snapshot[index] !== message);
    if (!live.isFresh && (options.prompt.length < live.promptLength || changedPrefix)) {
      // Same lease semantics as the initial acquisition: only the exact
      // instance acquired here is released on abort.
      await releaseLease(true);
      live = await acquireLeasedSession(true);
      if (interrupted) {
        if (lease !== null) await this.registry.releaseLeased(lease, true);
        throw new DOMException("Aborted", "AbortError");
      }
      reseed = true;
    }
    let turnClaimed = false;
    if (live.isFresh) {
      // A brand-new native session has seen nothing: the first turn must
      // seed the whole conversation, not just the latest user message.
      live.requestFullSeed();
      live.promptLength = 0;
      live.markSeen();
    }
    const trace = this.registry.nativeTrace;
    if (trace) {
      trace({
        zone: "language-model",
        kind: "tool-result-boundary",
        nativeSessionId: live.native.nativeSessionId,
        nativeTurnId: live.nativeTurnId,
        sendCount: live.nativeSendCount,
        turnBoundary: "result",
      });
    }
    const fresh = options.prompt.slice(live.promptLength);

    for (const [id, result] of toolResultsByCallId(fresh)) {
      const converted = toToolResult(result);
      const native = live.native.nativeSessionId;
      const accepted = live.resolvePending(id, converted);
      trace?.({
        zone: "language-model",
        kind: "tool-result-boundary",
        toolCallId: id,
        isError: converted.isError === true,
        nativeSessionId: native,
        nativeTurnId: live.nativeTurnId,
        sendCount: live.nativeSendCount,
        turnBoundary: accepted ? "result" : undefined,
      });
    }

    const fullSeed = live.takeFullSeed() || reseed;
    const turn = latestUserTurn(fullSeed ? options.prompt : fresh);
    if (fullSeed && !turn) {
      await releaseLease(true);
      throw new Error("ZCode reseeding requires a user message in the prompt");
    }
    if (turn) {
      if (!live.ownsTurnFor(turnToken)) {
        await this.registry.claimTurnFor(sessionID, live, turnToken);
        turnClaimed = true;
      }
      if (live.hasActiveTurn) {
        live.releaseTurnFor(turnToken);
        await releaseLease(false);
        // Mid-turn input cannot be steered into the running native turn;
        // fail explicitly instead of silently dropping it.
        throw new Error("ZCode mid-turn input is not supported; send it after the current turn completes");
      }
      if (!live.hasActiveTurn) {
        const providerOptions = options.providerOptions?.[this.providerOptionKey] as
          | Record<string, unknown>
          | undefined;
        const agent = typeof providerOptions?.[AGENT_OPTION] === "string" ? providerOptions[AGENT_OPTION] : "";
        const instructions =
          typeof providerOptions?.[INSTRUCTIONS_OPTION] === "string" ? providerOptions[INSTRUCTIONS_OPTION] : "";
        const preamble = [agent, instructions].filter((text) => text.length > 0).join("\n\n");
        const seedFull = fullSeed;
        // Images: session/send carries plain text only. If the seeded turn
        // contains file parts, fail closed instead of silently dropping them.
        const images = seedFull ? allImages(options.prompt) : turn.images;
        if (images.length > 0) {
          await releaseLease(true);
          throw new Error("ZCode sessions do not support image attachments; text only");
        }
        const body = seedFull ? fullConversationText(options.prompt) : turn.text;
        const text = live.prependPreamble(preamble) && preamble.length > 0 ? `${preamble}\n\n${body}` : body;
        live.setActiveTurn(true);
        try {
          await raceWithAbort(async () => {
            await live.native.send(text, { providerId: "account:zai-start-plan", modelId: this.modelId });
          });
          if (interrupted) throw new DOMException("Aborted", "AbortError");
        } catch (error) {
          // No active turn leaked: the failed/aborted send leaves the session
          // reusable, so the next turn can start cleanly.
          live.setActiveTurn(false);
          live.releaseTurnFor(turnToken);
          await releaseLease(true);
          if (fullSeed) live.requestFullSeed();
          if (reseed) {
            live.promptSnapshot = snapshot;
            live.promptLength = options.prompt.length;
          }
          throw error;
        }
      }
    }

    live.promptLength = options.prompt.length;
    live.promptSnapshot = snapshot;
    liveRef = live;
    if (!turnClaimed && !live.ownsTurnFor(turnToken)) {
      await this.registry.claimTurnFor(sessionID, live, turnToken);
      turnClaimed = true;
    }

    // The stream owns the turn from here on: cancellation settles the local
    // stream immediately (interrupt never waits for the stop RPC). The
    // completion hook fires on every close path of the owned step, and the
    // cancel path disarms as well — a stale signal never interrupts the
    // next turn. Reserve the turn ownership now so get()/close cannot
    // replace this session until the stream completes.
    await releaseLease(false);
    let controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined;
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (value) => {
        controller = value;
        try {
          value.enqueue({ type: "stream-start", warnings: [] });
        } catch {
          // Closed.
        }
        // Ownership completion is registered BEFORE attach so a finish
        // delivered synchronously by attach still fires it.
        live.onStepComplete = (controllerId) => {
          if (controllerId === value) {
            disarm();
            live.onStepComplete = null;
            // Completion is synchronous with finish so the continuation can
            // claim ownership without an await gap.
            if (!live.isInterrupting) live.releaseTurnFor(turnToken);
          }
        };
        live.attach(value);
      },
      cancel: () => {
        interrupt();
        live.detach();
        disarm();
      },
    });
    void controller;
    // Normal completion path: reader-driven disarm is handled by
    // LiveSession.onStepComplete + attach-side stepEnded check.
    return { stream };
  }

  /** Title, compaction summary, and generate run as one-off utility turns. */
  private async runUtility(
    kind: RequestKind,
    options: LanguageModelV3CallOptions,
    directory: string,
    tools: ToolDefinition[],
  ): Promise<LanguageModelV3StreamResult> {
    const content: Array<{ type: "text"; text: string }> = [];
    for (const message of options.prompt) {
      if (typeof message.content === "string") {
        content.push({ type: "text", text: message.content });
        continue;
      }
      for (const part of message.content) {
        if (part.type === "text") content.push({ type: "text", text: part.text });
        else if (part.type === "tool-call" || part.type === "tool-result") {
          content.push({ type: "text", text: JSON.stringify(part) });
        }
      }
    }
    void kind;

    const aborter = new AbortController();
    const combinedSignal =
      options.abortSignal !== undefined ? AbortSignal.any([aborter.signal, options.abortSignal]) : aborter.signal;
    const stopOnAbort = () => aborter.abort();
    options.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });

    let controller!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    let resolveController!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveController = resolve;
    });

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (value) => {
        controller = value;
        value.enqueue({ type: "stream-start", warnings: [] });
        resolveController();
      },
      cancel: () => {
        aborter.abort();
        options.abortSignal?.throwIfAborted();
      },
    });

    void (async () => {
      await ready;
      try {
        controller.enqueue({ type: "text-start", id: "utility-0" });
      } catch {
        return;
      }
      try {
        const result = await this.runUtilityTurn(directory, content, combinedSignal, tools);
        if (aborter.signal.aborted || combinedSignal.aborted) return;
        try {
          controller.enqueue({ type: "text-delta", id: "utility-0", delta: result.text });
          controller.enqueue({ type: "text-end", id: "utility-0" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: toAIUsage(result.usage),
          });
        } catch {
          // The stream was cancelled while the turn settled.
        }
      } catch (error) {
        if (aborter.signal.aborted || combinedSignal.aborted) return;
        try {
          controller.enqueue({ type: "error", error: new Error(redactText(error instanceof Error ? error.message : String(error))) });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "error", raw: "error" },
            usage: toAIUsage({}),
          });
        } catch {
          // The stream was cancelled while the turn settled.
        }
      } finally {
        options.abortSignal?.removeEventListener("abort", stopOnAbort);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
    })();

    return { stream };
  }

  private async runUtilityTurn(
    cwd: string,
    content: Array<{ type: "text"; text: string }>,
    signal: AbortSignal,
    tools: ToolDefinition[],
  ): Promise<{ text: string; usage: Record<string, number> }> {
    signal.throwIfAborted();
    const sessionId = `oneoff_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const session = await this.registry.get(sessionId, cwd, undefined, this.modelId, tools);
    void tools;
    let text = "";
    const onAbort = () => {
      void session.native.interrupt();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const collect = (async () => {
        for await (const event of session.native.subscribe()) {
          if (event.type === "message.delta" && event.text) text += event.text;
          if (event.type === "turn.terminal") {
            if (event.status === "failed") throw new Error(event.failure?.message ?? "utility turn failed");
            return;
          }
          if (event.type === "session.closed") {
            if (text.length === 0) throw new Error("utility turn closed before completing");
            return;
          }
        }
      })();
      await session.native.send(
        content.map((part) => part.text).join("\n\n"),
        { providerId: "account:zai-start-plan", modelId: this.modelId },
      );
      await Promise.race([
        collect,
        new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("one-off turn timed out")), 120_000);
          timer.unref?.();
        }),
      ]);
      const usage = await this.registry.hostInstance.usage(session.native.nativeSessionId);
      return { text, usage: usage === undefined ? {} : { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
    } finally {
      signal.removeEventListener("abort", onAbort);
      await this.registry.close(sessionId);
    }
  }
}
