/**
 * Executable identity: the pinned SHA-256 must match the installed binary,
 * and the CLI version probe must report 0.18.0. Tampered bytes must fail
 * closed before any spawn.
 */

import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZCodeHost, EXPECTED_BINARY_SHA256 } from "../src/host.js";
import type { AuthPaths } from "../src/auth.js";

const LIVE = describe;

const BIN = process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs";

LIVE("executable identity", () => {
  test("sha256 of the installed binary equals the expected digest", async () => {
    const bytes = await readFile(BIN);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(digest).toBe(EXPECTED_BINARY_SHA256);
  });

  test("unknown binary bytes fail closed without spawning", async () => {
    // Isolated synthetic credentials: startup must reach the identity check
    // regardless of the real store. The real store is never read or written.
    const dir = await mkdtemp(join(tmpdir(), "zcode-identity-"));
    try {
      const secret = "synthetic-identity-secret";
      const iv = Buffer.from("123456789012", "utf8");
      const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
      const ciphertext = Buffer.concat([cipher.update("synthetic-token", "utf8"), cipher.final()]);
      const encrypted = `enc:v2:env:id:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
      const authPaths: AuthPaths = {
        secretFile: join(dir, "secret"),
        credentialsFile: join(dir, "credentials.json"),
        builtinConfigFile: join(dir, "builtin.json"),
        personalConfigFile: join(dir, "personal.json"),
      };
      await writeFile(authPaths.secretFile, secret);
      await writeFile(authPaths.credentialsFile, JSON.stringify({ zcodejwttoken: encrypted }));
      await writeFile(authPaths.builtinConfigFile, JSON.stringify({ revision: 1 }));
      const host = new ZCodeHost({ appVersion: "4.0.0", zcodeBin: "/bin/true", authPaths } as never);
      let error: unknown;
      try {
        await host.ensureStarted();
      } catch (e) {
        error = e;
      }
      expect(String(error)).toContain("identity");
      expect(host.startedForTest).toBe(false);
      await host.close();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("doctor reports the pinned CLI version on the real binary", async () => {
    const { spawn } = await import("node:child_process");
    const version: string = await new Promise((resolve, reject) => {
      const child = spawn("node", [BIN, "--version"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error("version failed"))));
    });
    expect(version).toContain("0.18.0");
  });
});
