import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv, createHash } from "node:crypto";
import { ZCodeHost } from "../src/host.js";

describe("host shutdown during version probe", () => {
  test("closing while cliVersion is blocked prevents a later app-server spawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-close-probe-"));
    const secretFile = join(dir, "secret");
    const credentialsFile = join(dir, "credentials.json");
    const builtinConfigFile = join(dir, "builtin.json");
    const secret = "test secret for shutdown";
    const iv = Buffer.from("123456789012", "utf8");
    const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
    const ciphertext = Buffer.concat([cipher.update("synthetic-token", "utf8"), cipher.final()]);
    const encrypted = `enc:v2:env:id:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
    await writeFile(secretFile, secret);
    await writeFile(credentialsFile, JSON.stringify({ zcodejwttoken: encrypted }));
    await writeFile(builtinConfigFile, JSON.stringify({ revision: 1 }));
    const host = new ZCodeHost({
      zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
      authPaths: { secretFile, credentialsFile, builtinConfigFile, personalConfigFile: join(dir, "personal.json") },
    });
    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((resolve) => (enteredProbe = resolve));
    (host as unknown as { options: { versionProbe: (file: string, env: Record<string, string>, signal: AbortSignal) => Promise<string | null> } }).options.versionProbe = async (_file, _env, signal) => {
      enteredProbe();
      return new Promise((resolve) => {
        const aborted = () => resolve(null);
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
      });
    };
    const startup = host.ensureStarted().catch(() => undefined);
    await probeEntered;
    const snapshotDir = host.snapshotDirForTest;
    await host.close();
    await startup;
    expect(host.snapshotDirForTest).toBeNull();
    expect(host.startedForTest).toBe(false);
    expect(snapshotDir !== null && (await Bun.file(join(snapshotDir, "app-server.cjs")).exists())).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  test("close racing an outstanding ensureStarted call is idempotent", async () => {
    const host = new ZCodeHost();
    const firstClose = host.close();
    const secondClose = host.close();
    await Promise.all([firstClose, secondClose]);
    await expect(host.ensureStarted()).rejects.toThrow("closed");
    expect(host.startedForTest).toBe(false);
  });
});
