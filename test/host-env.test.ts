/**
 * Host child-environment scoping: the app-server child gets no ambient proxy
 * or extra CA, and a capture proxy only when a caller passes the explicit
 * `captureProxy` option.
 *
 * Startup fails closed right after the version probe (which records the env),
 * so no app-server child is spawned.
 */

import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZCodeHost } from "../src/host.js";
import type { AuthPaths, CaptureProxyConfig } from "../src/auth.js";

const BIN = process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs";

async function syntheticAuthPaths(dir: string): Promise<AuthPaths> {
  const secret = "synthetic-host-env-secret";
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
  return authPaths;
}

/** Run startup up to the version probe and return the child env it saw. */
async function probedChildEnv(options: { env: NodeJS.ProcessEnv; captureProxy?: CaptureProxyConfig }): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-host-env-"));
  let seen: Record<string, string> = {};
  const host = new ZCodeHost({
    zcodeBin: BIN,
    appVersion: "4.0.0",
    authPaths: await syntheticAuthPaths(dir),
    env: options.env,
    captureProxy: options.captureProxy,
    versionProbe: async (_file, env) => {
      seen = { ...env };
      return null;
    },
  });
  try {
    await expect(host.ensureStarted()).rejects.toThrow("does not match pinned");
  } finally {
    await host.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return seen;
}

describe("app-server child environment", () => {
  test("never inherits proxy or extra CA from the ambient environment", async () => {
    const path = process.env.PATH ?? "/usr/bin";
    const env = await probedChildEnv({
      env: {
        PATH: path,
        HOME: process.env.HOME,
        ZCODE_HTTP_PROXY: "http://127.0.0.1:9999",
        ZCODE_NO_PROXY: "localhost,127.0.0.1",
        NODE_EXTRA_CA_CERTS: "/tmp/ambient-ca.pem",
        HTTP_PROXY: "http://proxy:3128",
        HTTPS_PROXY: "http://proxy:3128",
        ALL_PROXY: "socks5://proxy:1080",
        SSL_CERT_FILE: "/tmp/ambient-ca.pem",
      },
    });
    for (const key of [
      "ZCODE_HTTP_PROXY",
      "ZCODE_NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "SSL_CERT_FILE",
    ]) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.PATH).toBe(path);
    expect(env.ZCODE_APP_VERSION).toBe("4.0.0");
  });

  test("applies the capture proxy only from the explicit config", async () => {
    const env = await probedChildEnv({
      env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: "/tmp/ambient-ca.pem" },
      captureProxy: { proxyUrl: "http://127.0.0.1:4321", caFile: "/tmp/capture-ca.pem" },
    });
    expect(env.ZCODE_HTTP_PROXY).toBe("http://127.0.0.1:4321");
    expect(env.ZCODE_NO_PROXY).toBe("localhost,127.0.0.1");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/capture-ca.pem");
  });
});
