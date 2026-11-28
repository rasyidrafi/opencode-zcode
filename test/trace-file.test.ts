/**
 * Safe trace file regressions: exclusive creation only, private mode, no
 * opening/append/chmod of existing regular files, hardlinks, or symlinks,
 * serialized writes, and disposal that awaits every queued record.
 */

import { describe, expect, test } from "bun:test";
import { chmod, link, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSafeTraceFileSink } from "../src/trace-file.js";
import type { SafeTraceRecord } from "../src/protocol.js";

function record(overrides: Partial<SafeTraceRecord> = {}): SafeTraceRecord {
  return { zone: "bridge", kind: "mcp-request", toolCallId: "zcode_tool_1", ...overrides };
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-trace-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("safe trace file sink", () => {
  test("creates a private 0600 file and preserves JSON id types", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "trace.jsonl");
      const sink = await openSafeTraceFileSink(file);
      sink.record(record({ mcpRequestId: 7, isError: false }));
      sink.record(record({ kind: "mcp-response", mcpRequestId: 7, mcpResponseId: 7, isError: true }));
      await sink.close();

      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ kind: "mcp-request", mcpRequestId: 7, toolCallId: "zcode_tool_1", isError: false });
      expect(typeof lines[0].mcpRequestId).toBe("number");
      expect(lines[1]).toMatchObject({ kind: "mcp-response", mcpRequestId: 7, mcpResponseId: 7, isError: true });
    });
  });

  test("refuses an existing regular file without modifying it", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "trace.jsonl");
      await writeFile(file, "prior\n", { mode: 0o644 });
      await chmod(file, 0o644);
      const before = await stat(file);

      await expect(openSafeTraceFileSink(file)).rejects.toThrow();
      const after = await stat(file);
      expect(await readFile(file, "utf8")).toBe("prior\n");
      expect(after.mode & 0o777).toBe(0o644);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });
  });

  test("refuses a hardlink without modifying either name", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "target.jsonl");
      const hard = join(dir, "hard.jsonl");
      await writeFile(target, "keep\n", { mode: 0o640 });
      await chmod(target, 0o640);
      await link(target, hard);
      const before = await stat(target);
      expect((await stat(hard)).ino).toBe(before.ino);

      await expect(openSafeTraceFileSink(hard)).rejects.toThrow();
      const after = await stat(target);
      expect(await readFile(target, "utf8")).toBe("keep\n");
      expect(await readFile(hard, "utf8")).toBe("keep\n");
      expect((await stat(hard)).ino).toBe(before.ino);
      expect(after.mode & 0o777).toBe(0o640);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });
  });

  test("refuses a symlink target and leaves the link and target untouched", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "target.jsonl");
      const linkPath = join(dir, "link.jsonl");
      await writeFile(target, "keep\n", { mode: 0o600 });
      await symlink(target, linkPath);
      const before = await stat(target);
      expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);

      await expect(openSafeTraceFileSink(linkPath)).rejects.toThrow();
      const after = await stat(target);
      expect(await readFile(target, "utf8")).toBe("keep\n");
      expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(after.mode & 0o777).toBe(0o600);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });
  });

  test("refuses a non-regular trace path", async () => {
    await withTempDir(async (dir) => {
      await expect(openSafeTraceFileSink(dir)).rejects.toThrow();
      expect((await stat(dir)).isDirectory()).toBe(true);
    });
  });

  test("disposal awaits every queued write in order", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "trace.jsonl");
      const sink = await openSafeTraceFileSink(file);
      const total = 200;
      for (let index = 0; index < total; index += 1) {
        sink.record(record({ zone: "registry", kind: "native-send", sendCount: index }));
      }
      // No explicit flush: close() must be the barrier for all queued writes.
      await sink.close();
      await sink.close();

      const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(lines).toHaveLength(total);
      expect(lines.map((line) => line.sendCount)).toEqual(Array.from({ length: total }, (_, index) => index));
    });
  });

  test("errors after disposal are captured, not thrown into trace callers", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "trace.jsonl");
      const sink = await openSafeTraceFileSink(file);
      await sink.close();
      const warn = console.warn;
      console.warn = () => {};
      try {
        expect(() => sink.record(record())).not.toThrow();
        await expect(sink.flush()).rejects.toThrow(/closed/);
      } finally {
        console.warn = warn;
      }
    });
  });
});
