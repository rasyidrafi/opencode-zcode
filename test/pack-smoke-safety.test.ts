/**
 * Pack-smoke directory safety.
 *
 * `PACK_SMOKE_DIR` names the parent only. A run must create a fresh private
 * child, never remove or truncate the parent, and stay safe when the override
 * is `.` or when multiple runs start concurrently.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "..", "scripts", "pack-smoke.mjs");
const dirs: string[] = [];

async function tempParent(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-pack-parent-"));
  dirs.push(dir);
  return dir;
}

interface PrepareResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function prepare(cwd: string, parent: string): Promise<PrepareResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", [script], {
      cwd,
      env: { ...process.env, PACK_SMOKE_DIR: parent, PACK_SMOKE_PREPARE_ONLY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function sentinel(parent: string): Promise<string> {
  const path = join(parent, "sentinel.txt");
  await writeFile(path, "preserve-me\n");
  return path;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("pack-smoke parent safety", () => {
  test("preserves an absolute override parent and its sentinel", async () => {
    const parent = await tempParent();
    const marker = await sentinel(parent);
    const result = await prepare(parent, parent);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(await readFile(marker, "utf8")).toBe("preserve-me\n");

    const work = result.stdout.trim();
    expect(work.startsWith(join(parent, "opencode-zcode-pack-")), work).toBe(true);
    expect(dirname(work)).toBe(parent);
    expect(existsSync(work)).toBe(true);
    expect((await stat(work)).mode & 0o777).toBe(0o700);
  });

  test("override '.' keeps the caller's directory and files", async () => {
    const parent = await tempParent();
    const marker = await sentinel(parent);
    const result = await prepare(parent, ".");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(await readFile(marker, "utf8")).toBe("preserve-me\n");

    const work = result.stdout.trim();
    expect(work.startsWith(join(parent, "opencode-zcode-pack-")), work).toBe(true);
    expect(existsSync(parent)).toBe(true);
    expect(existsSync(work)).toBe(true);
  });

  test("concurrent runs share a parent but get distinct private children", async () => {
    const parent = await tempParent();
    const marker = await sentinel(parent);
    const [first, second] = await Promise.all([prepare(parent, parent), prepare(parent, parent)]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(second.stderr).toBe("");

    const a = first.stdout.trim();
    const b = second.stdout.trim();
    expect(a).not.toBe(b);
    expect(dirname(a)).toBe(parent);
    expect(dirname(b)).toBe(parent);
    expect((await stat(a)).mode & 0o777).toBe(0o700);
    expect((await stat(b)).mode & 0o777).toBe(0o700);
    expect(await readFile(marker, "utf8")).toBe("preserve-me\n");
  });
});
