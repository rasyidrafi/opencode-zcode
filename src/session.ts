/**
 * Native-session wrapper: subscription, one turn at a time, event fan-out.
 *
 * A `ZCodeSession` owns one native session (created by the host), streams
 * normalized harness events to subscribers, and supports interruption via
 * `session/stop`. Session lifecycle (create/close) belongs to the host.
 *
 * Subscriptions are persistent: a subscriber keeps receiving events across
 * turns until the session closes or the subscriber stops iterating. The
 * pump in the registry relies on this to observe every turn.
 */

import type { HarnessEvent } from "./events.js";
import type { ZCodeHost } from "./host.js";

export interface SessionInfo {
  nativeSessionId: string;
  status: "open" | "stopped";
  model: string;
}

export class ZCodeSession {
  private _info: SessionInfo;
  get info(): SessionInfo {
    return this._info;
  }
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private closed = false;
  private terminal: { status: "completed" | "failed"; message?: string } | null = null;

  constructor(
    private readonly host: ZCodeHost,
    readonly nativeSessionId: string,
    readonly model: string,
  ) {
    this._info = { nativeSessionId, status: "open", model };
  }

  onSendComplete?: () => void;

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Subscribe to events. Yields until the consumer stops iterating or the
   * session closes; turn terminals are ordinary events in the stream, not
   * the end of the subscription.
   */
  subscribe(): AsyncIterable<HarnessEvent> {
    const listeners = this.listeners;
    let queue: HarnessEvent[] = [];
    let resolveWait: (() => void) | null = null;
    let done = false;
    const push = (event: HarnessEvent) => {
      queue.push(event);
      resolveWait?.();
      resolveWait = null;
    };
    const listener = (event: HarnessEvent) => push(event);
    listeners.add(listener);
    const self = this;
    return {
      [Symbol.asyncIterator]: async function* () {
        try {
          while (!done) {
            if (queue.length === 0) {
              if (self.closed) return;
              await new Promise<void>((resolve) => {
                resolveWait = resolve;
              });
              continue;
            }
            const event = queue.shift()!;
            if (event.type === "turn.terminal") {
              self.terminal = { status: event.status, message: event.failure?.message };
            }
            yield event;
          }
        } finally {
          listeners.delete(listener);
          done = true;
        }
      },
    };
  }

  /** Host sink entry point (called from the host's session/event routing). */
  handleHarnessEvent(event: HarnessEvent): void {
    if (this.closed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break event delivery.
      }
    }
    if (event.type === "turn.terminal") {
      this.terminal = { status: event.status, message: event.failure?.message };
    }
    if (event.type === "session.closed") {
      this._info = { nativeSessionId: this.nativeSessionId, status: "stopped", model: this.model };
    }
  }

  /** Transport failure: wake subscribers and mark the session stopped. */
  handleTransportDeath(): void {
    if (this.closed) return;
    this._info = { nativeSessionId: this.nativeSessionId, status: "stopped", model: this.model };
    for (const listener of [...this.listeners]) {
      try {
        listener({ type: "session.closed" });
      } catch {
        // Ignore.
      }
    }
  }

  async send(content: string, modelSelection: { providerId: string; modelId: string; reasoningLevel?: string }): Promise<void> {
    if (this.closed) throw new Error("session is closed");
    this.terminal = null;
    await this.host.send(this.nativeSessionId, content, modelSelection);
    this.onSendComplete?.();
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    await this.host.stop(this.nativeSessionId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this._info = { nativeSessionId: this.nativeSessionId, status: "stopped", model: this.model };
    for (const listener of [...this.listeners]) {
      try {
        listener({ type: "session.closed" });
      } catch {
        // Ignore.
      }
    }
    await this.host.closeSession(this.nativeSessionId);
  }
}
