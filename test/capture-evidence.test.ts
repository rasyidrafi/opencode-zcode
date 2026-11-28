/**
 * Safe capture-evidence artifact.
 *
 * The evidence writer is test-only, but it must fail strongly: an explicitly
 * selected path is never truncated, never follows a symlink, and new parent
 * directories are private. Existing files and symlink targets stay untouched.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeCaptureEvidence } from "./capture-evidence.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-evidence-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const input = {
  invalidCount: 0,
  records: [
    { toolNames: [], toolCount: 0 },
    { toolNames: ["mcp__opencode__shell"], toolCount: 1 },
  ],
};

describe("capture evidence artifact", () => {
  test("writes only safe fields with a private parent and 0600 file", async () => {
    const base = await tempDir();
    const path = join(base, "nested", "evidence.json");
    await writeCaptureEvidence({
      path,
      input,
      now: new Date("2026-01-02T03:04:05.000Z"),
      nodeVersion: "v-test",
      platform: "test-platform",
    });

    const fileMode = (await stat(path)).mode & 0o777;
    expect(fileMode).toBe(0o600);
    const parentMode = (await stat(dirname(path))).mode & 0o777;
    expect(parentMode).toBe(0o700);

    const artifact = JSON.parse(await readFile(path, "utf8"));
    expect(Object.keys(artifact).sort()).toEqual([
      "generatedAt",
      "invalidCount",
      "node",
      "platform",
      "records",
      "schema",
    ]);
    expect(artifact).toMatchObject({
      schema: "opencode-zcode.capture.v1",
      generatedAt: "2026-01-02T03:04:05.000Z",
      node: "v-test",
      platform: "test-platform",
      invalidCount: 0,
      records: input.records,
    });
    for (const record of artifact.records) {
      expect(Object.keys(record).sort()).toEqual(["toolCount", "toolNames"]);
    }
  });

  test("refuses an existing file without truncating it", async () => {
    const base = await tempDir();
    const path = join(base, "evidence.json");
    await writeFile(path, "keep-me\n", { mode: 0o644 });
    const before = await stat(path);

    await expect(writeCaptureEvidence({ path, input })).rejects.toThrow(/EEXIST/);

    expect(await readFile(path, "utf8")).toBe("keep-me\n");
    const after = await stat(path);
    expect(after.mode).toBe(before.mode);
    expect(after.size).toBe(before.size);
  });

  test("refuses a symlink without touching its target", async () => {
    const base = await tempDir();
    const target = join(base, "target.json");
    const link = join(base, "evidence.json");
    await writeFile(target, "symlink-target\n");
    await symlink(target, link);

    await expect(writeCaptureEvidence({ path: link, input })).rejects.toThrow(/EEXIST/);

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe("symlink-target\n");
    expect(await readFile(link, "utf8")).toBe("symlink-target\n");
  });

  test("creates missing nested parents privately without changing existing parents", async () => {
    const base = await tempDir();
    await mkdir(join(base, "existing"), { mode: 0o755 });
    const before = (await stat(join(base, "existing"))).mode & 0o777;

    await writeCaptureEvidence({ path: join(base, "existing", "a", "b", "evidence.json"), input });

    expect((await stat(join(base, "existing"))).mode & 0o777).toBe(before);
    expect((await stat(join(base, "existing", "a"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(base, "existing", "a", "b"))).mode & 0o777).toBe(0o700);
  });
});
