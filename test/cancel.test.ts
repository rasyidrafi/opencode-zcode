/**
 * Cancellation before startup/send: pre-aborted and mid-get aborts must
 * settle instead of hanging a hung startup and instead of dropping input.
 */

import { describe, expect, test } from "bun:test";
import { ZCodeSessionRegistry } from "../src/session-registry.js";
import { ZCodeLanguageModel } from "../src/language-model.js";
import type { HarnessEvent, HarnessToolBridge, ToolDefinition } from "../src/events.js";

const LIVE = describe;

const tools: ToolDefinition[] = [{ name: "read", inputSchema: { type: "object" } }];

describe("cancellation before startup/send", () => {
  test("pre-aborted doStream rejects immediately", async () => {
    let created = 0;
    const host = {
      registerSink() {},
      async createSession() {
        created += 1;
        return { nativeSessionId: "n-pre", snapshot: {} };
      },
      async send() {},
      async stop() {},
      async closeSession() {},
      async usage() {
        return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      },
      async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const controller = new AbortController();
    controller.abort();
    let error: unknown;
    try {
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema })),
        headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "pre-1", "x-opencode-zcode-directory": "/tmp" },
        abortSignal: controller.signal,
        system: [],
        mode: "regular",
        temperature: 0,
        topP: 1,
        topK: 40,
        presencePenalty: 0,
        frequencyPenalty: 0,
        seed: 1,
        providerOptions: {},
        promptMetadata: {},
        maxOutputTokens: undefined,
        stopSequences: undefined,
        titleGeneration: undefined,
        toolChoice: { type: "auto" },
        instructions: undefined,
      } as never);
    } catch (e) {
      error = e;
    }
    expect((error as { name?: string })?.name).toBe("AbortError");
    expect(created).toBe(0);
    await registry.closeAll();
  });

  test("abort during hanging registry.get settles without hanging startup", async () => {
    let releaseGet: () => void = () => {};
    const host = {
      registerSink() {},
      createSession() {
        return new Promise((resolve) => {
          releaseGet = () => resolve({ nativeSessionId: "n-hang", snapshot: {} });
        });
      },
      async send() {},
      async stop() {},
      async closeSession() {},
      async usage() {
        return { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      },
      async close() {},
    };
    const registry = new ZCodeSessionRegistry({}, undefined, host as unknown as never);
    const model = new ZCodeLanguageModel("GLM-5.3-Flash", {}, registry);
    const controller = new AbortController();
    const streamPromise = model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema })),
      headers: { "x-opencode-zcode-kind": "primary", "x-opencode-session-id": "hang-1", "x-opencode-zcode-directory": "/tmp" },
      abortSignal: controller.signal,
      system: [],
      mode: "regular",
      temperature: 0,
      topP: 1,
      topK: 40,
      presencePenalty: 0,
      frequencyPenalty: 0,
      seed: 1,
      providerOptions: {},
      promptMetadata: {},
      maxOutputTokens: undefined,
      stopSequences: undefined,
      titleGeneration: undefined,
      toolChoice: { type: "auto" },
      instructions: undefined,
    } as never);
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    releaseGet();
    let error: unknown;
    try {
      const result = await Promise.race([
        streamPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("doStream hung on abort during get")), 3_000)),
      ]);
      // If it resolved to a stream, consuming it must also settle.
      const reader = (result as { stream: ReadableStream<unknown> }).stream.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch (e) {
      error = e;
    }
    expect(error instanceof Error && (error as Error).message === "doStream hung on abort during get").toBe(false);
    await registry.closeAll();
  });
});
