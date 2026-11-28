/**
 * Plugin disposal regressions: the opt-in trace sink is flushed after the
 * registry shuts down, and an unsafe trace path must not break setup or
 * teardown.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZCodePlugin } from "../src/plugin.js";
import { getGlobalRegistry } from "../src/shared.js";

function fakeContext() {
  return {
    storage: {
      get: async () => undefined,
      set: async () => undefined,
    },
    provider: {
      transform: async (run: (editor: { add: (entry: unknown) => void }) => void) => {
        run({ add: () => undefined });
      },
    },
    aisdk: { hook: async () => undefined },
    session: { hook: async () => undefined },
    agent: { get: async () => ({ data: { system: "" } }) },
  };
}

async function withTraceEnv<T>(file: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.ZCODE_SAFE_TRACE_FILE;
  process.env.ZCODE_SAFE_TRACE_FILE = file;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.ZCODE_SAFE_TRACE_FILE;
    else process.env.ZCODE_SAFE_TRACE_FILE = previous;
  }
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-plugin-trace-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("plugin safe trace disposal", () => {
  test("disposal awaits the trace flush before returning", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "trace.jsonl");
      await withTraceEnv(file, async () => {
        const cleanup = await ZCodePlugin.setup(fakeContext() as never);
        const registry = getGlobalRegistry();
        expect(registry).toBeDefined();
        registry!.nativeTraceSink?.({
          zone: "bridge",
          kind: "mcp-request",
          mcpRequestId: 3,
          toolCallId: "zcode_tool_1",
          isError: false,
        });
        expect(typeof cleanup).toBe("function");
        await cleanup?.();

        const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ kind: "mcp-request", mcpRequestId: 3, toolCallId: "zcode_tool_1" });
        expect((await stat(file)).mode & 0o777).toBe(0o600);
      });
    });
  });

  test("an unsafe trace path is ignored and disposal still completes", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "target.jsonl");
      const link = join(dir, "link.jsonl");
      await writeFile(target, "keep\n", { mode: 0o600 });
      await symlink(target, link);
      await withTraceEnv(link, async () => {
        const warn = console.warn;
        console.warn = () => {};
        let cleanup: Awaited<ReturnType<typeof ZCodePlugin.setup>>;
        try {
          cleanup = await ZCodePlugin.setup(fakeContext() as never);
        } finally {
          console.warn = warn;
        }
        const registry = getGlobalRegistry();
        expect(registry?.nativeTraceSink).toBeNull();
        expect(typeof cleanup).toBe("function");
        await cleanup?.();
        expect(await readFile(target, "utf8")).toBe("keep\n");
      });
    });
  });
});
