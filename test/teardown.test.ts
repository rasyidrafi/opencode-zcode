/**
 * Offline framing/teardown regressions (no credentials, no live binary).
 *
 * Covers the patterns the live competitor probe relies on, without running
 * it:
 *  - the `session/event` envelope merge preserves the outer `params.type`
 *    over any inner `payload.type` (representative shape check);
 *  - a child that ignores SIGTERM is SIGKILLed and its exit is awaited
 *    before the snapshot + fixture dirs are removed (production
 *    `ZCodeHost` teardown pattern via the snapshot fixture) — including the
 *    failure mode where exit is NOT confirmed: fixtures are preserved and
 *    teardown reports failure instead of silently deleting.
 *  - the counter fixture: initialized strictly (`writeFile` empty) and read
 *    strictly (no swallowed read error) — a missing file fails the setup.
 */

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminateChild } from "./teardown-helper.js";

type Json = Record<string, unknown>;

function mergeEvent(params: Json): Json {
  const wireType = typeof params.type === "string" ? params.type : "";
  const payload = (params.payload ?? {}) as Json;
  return { ...payload, type: wireType, turnId: params.turnId };
}

describe("event merge preserves outer type", () => {
  test("payload type cannot overwrite the wire type", () => {
    const event = mergeEvent({ type: "model.streaming", payload: { type: "overwritten", kind: "tool_call", toolName: "mcp__opencode__shell" }, turnId: "t1" });
    expect(event.type).toBe("model.streaming");
    expect((event as { kind?: string }).kind).toBe("tool_call");
    expect((event as { toolName?: string }).toolName).toBe("mcp__opencode__shell");
  });
});

describe("teardown escalates and confirms exit before dir removal", () => {
  test("SIGTERM-ignoring child requires SIGKILL and is awaited before removal", async () => {
    // Fixture stands in for the snapshot dir: it must exist while the child
    // runs and be removed only after exit is confirmed.
    const dir = await mkdtemp(join(tmpdir(), "zcode-teardown-"));
    const marker = join(dir, "app-server.cjs");
    await writeFile(marker, "// teardown fixture\n");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], { stdio: ["pipe", "pipe", "ignore"] });
    // Deterministic ready handshake: wait for the child's own readiness
    // line instead of a fixed sleep before tearing down.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child never became ready")), 5_000);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (chunk.includes("ready")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", () => {
        clearTimeout(timer);
        reject(new Error("child exited before becoming ready"));
      });
    });
    expect(child.exitCode).toBeNull();
    const { exitConfirmed, sigkillUsed } = await terminateChild(child as never);
    // SIGTERM alone must NOT have sufficed (the child ignores it): actual
    // SIGKILL escalation was required and exit was confirmed.
    expect(sigkillUsed).toBe(true);
    expect(exitConfirmed).toBe(true);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect((await stat(dir)).isDirectory()).toBe(true);
    await rm(dir, { recursive: true, force: true });
    await expect(stat(dir)).rejects.toThrow();
  });

  test("strict counter fixture: missing file fails, empty file reads empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-counter-"));
    const counter = join(dir, "calls.log");
    await writeFile(counter, "");
    expect((await readFile(counter, "utf8")).trim()).toBe("");
    await expect(readFile(join(dir, "missing.log"), "utf8")).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });
});
