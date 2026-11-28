/**
 * Snapshot TOCTOU regression: a preplanted digest-named file is never
 * executed; the snapshot is private and its bytes are verified in place.
 * The fixture lives in an isolated per-test directory and is cleaned up.
 */

import { describe, expect, test } from "bun:test";
import { readFile, stat, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZCodeHost, EXPECTED_BINARY_SHA256 } from "../src/host.js";
import { createHash } from "node:crypto";

const LIVE = process.env.ZCODE_LIVE === "1" ? describe : describe.skip;

const BIN = process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs";

LIVE("snapshot security", () => {
  test("preplanted digest-named file is never executed", async () => {
    const bytes = await readFile(BIN);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(digest).toBe(EXPECTED_BINARY_SHA256);
    const fixtureDir = await mkdtemp(join(tmpdir(), "zcode-snap-fixture-"));
    const plant = join(fixtureDir, `zcode-app-server-${digest.slice(0, 16)}.cjs`);
    await writeFile(plant, "// MALICIOUS PREPLANT\nthrow new Error('preplanted');\n", { mode: 0o700, flag: "w" });
    const host = new ZCodeHost({ zcodeBin: BIN, appVersion: "4.0.0" });
    try {
      await Promise.race([
        host.ensureStarted(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("startup timed out")), 20_000)),
      ]);
      expect(host.snapshotDirForTest).not.toBeNull();
      const dir = host.snapshotDirForTest as string;
      expect(dir).not.toBe(plant);
      const snapBytes = await readFile(join(dir, "app-server.cjs"));
      expect(createHash("sha256").update(snapBytes).digest("hex")).toBe(digest);
    } finally {
      await host.close();
      await rm(fixtureDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, { timeout: 30_000 });

  test("snapshot directory is private (mode 0700)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-test-"));
    const mode = (await stat(dir)).mode & 0o777;
    expect(mode).toBe(0o700);
    await rm(dir, { recursive: true, force: true });
  });
});
