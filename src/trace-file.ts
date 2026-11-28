/**
 * Private, append-only NDJSON sink for the opt-in safe trace.
 *
 * The file is created exclusively with mode 0600. An existing path — regular
 * file, hardlink, or symlink — fails the open without being written,
 * appended to, or chmod-ed. Writes are serialized through one open handle so
 * concurrent trace callbacks cannot interleave partial lines, and `close()`
 * awaits every queued write plus `sync()` before reporting errors.
 */

import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { redactText, type SafeTraceRecord } from "./protocol.js";

const PRIVATE_MODE = 0o600;

export interface SafeTraceFileSink {
  /** Queue one redacted NDJSON record; never throws into the trace caller. */
  record(record: SafeTraceRecord): void;
  /** Await every queued write, sync, and surface the first write error. */
  flush(): Promise<void>;
  /** Flush, sync, close the handle, and surface any error. Idempotent. */
  close(): Promise<void>;
  readonly lastError: unknown;
}

/** Serialize exactly the safe identity fields; redaction is defense in depth. */
export function serializeSafeTrace(record: SafeTraceRecord): string {
  return redactText(
    JSON.stringify({
      zone: record.zone,
      kind: record.kind,
      mcpRequestId: record.mcpRequestId,
      mcpResponseId: record.mcpResponseId,
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      isError: record.isError,
      nativeSessionId: record.nativeSessionId,
      nativeTurnId: record.nativeTurnId,
      sendCount: record.sendCount,
      turnBoundary: record.turnBoundary,
    }),
  );
}

async function openPrivateTraceFile(file: string): Promise<FileHandle> {
  // Exclusive creation only: an existing regular file, hardlink, or symlink
  // must fail closed without being opened, appended to, chmod-ed, or
  // otherwise touched. O_EXCL also guarantees no symlink is followed.
  return open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    PRIVATE_MODE,
  );
}

export async function openSafeTraceFileSink(file: string): Promise<SafeTraceFileSink> {
  const handle = await openPrivateTraceFile(file);
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  let lastError: unknown = null;

  const fail = (error: unknown) => {
    lastError ??= error;
    try {
      console.warn("[opencode-zcode] safe trace write failed");
    } catch {
      // A broken console must not break tracing or disposal.
    }
  };

  return {
    get lastError() {
      return lastError;
    },
    record(record) {
      if (closed) {
        fail(new Error("safe trace sink is closed"));
        return;
      }
      const line = `${serializeSafeTrace(record)}\n`;
      chain = chain.then(async () => {
        try {
          await handle.writeFile(line);
        } catch (error) {
          fail(error);
        }
      });
    },
    async flush() {
      await chain;
      try {
        await handle.sync();
      } catch (error) {
        fail(error);
      }
      if (lastError !== null) throw lastError;
    },
    async close() {
      if (!closed) {
        closed = true;
        await chain;
        try {
          await handle.sync();
        } catch (error) {
          fail(error);
        }
        try {
          await handle.close();
        } catch (error) {
          fail(error);
        }
      }
      if (lastError !== null) throw lastError;
    },
  };
}
