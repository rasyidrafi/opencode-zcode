/**
 * Shared child teardown for test probes (offline + live).
 *
 * Terminates a child with SIGTERM, then SIGKILL escalation, awaiting
 * confirmed exit after each attempt. Returns `{ exitConfirmed, sigkillUsed }`.
 *
 * NOTE: this intentionally lives in test code. Production teardown lives in
 * `ZCodeHost.finishClose` (src/host.ts), which is private and coupled to host
 * state (client, snapshot removal, bridge servers, exitPromise binding);
 * extracting it now would change live session teardown semantics. The helper
 * below replicates its kill-escalation block without touching host internals.
 */

import type { ChildProcess } from "node:child_process";

export async function terminateChild(child: ChildProcess | null): Promise<{ exitConfirmed: boolean; sigkillUsed: boolean }> {
  if (child === null) return { exitConfirmed: true, sigkillUsed: false };
  let sigkillUsed = false;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      child.kill(signal);
    } catch {
      /* already dead */
    }
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(child.exitCode !== null || child.signalCode !== null), 3_000);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    if (signal === "SIGKILL") sigkillUsed = true;
    if (exited) return { exitConfirmed: true, sigkillUsed };
  }
  return { exitConfirmed: false, sigkillUsed };
}
