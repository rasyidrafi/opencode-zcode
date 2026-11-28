/**
 * Auth material for the ZCode app-server: the encrypted local token.
 *
 * The ZCode desktop stores provider credentials encrypted on disk. The
 * protocol-relevant pieces are the credential secret
 * (`~/.config/opencode-zcode/credential-secret`, mode 0600), the encrypted
 * store (`~/.zcode/v2/credentials.json`, key `zcodejwttoken`, format
 * `enc:v2:env:<id>:<iv>.<tag>.<ciphertext>` AES-256-GCM with the SHA-256 of
 * the secret as key), and the builtin provider config (the installed
 * application's `zcode-builtin.json`, or `/opt/ZCode/resources/...`).
 *
 * Nothing here logs or returns the token except through the runtime-headers
 * callback, which the app-server consumes in memory.
 */

import { createDecipheriv, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CredentialMaterial {
  /** Decrypted token. Never log this. */
  readonly token: string;
  readonly secretFile: string;
}

export interface AuthPaths {
  readonly secretFile: string;
  readonly credentialsFile: string;
  readonly builtinConfigFile: string;
  readonly personalConfigFile: string;
}

export function defaultAuthPaths(overrides: Partial<AuthPaths> = {}): AuthPaths {
  const home = homedir();
  return {
    secretFile: join(home, ".config", "opencode-zcode", "credential-secret"),
    credentialsFile: join(home, ".zcode", "v2", "credentials.json"),
    builtinConfigFile: "/opt/ZCode/resources/config/provider/zcode-builtin.json",
    personalConfigFile: join(home, ".zcode", "v2", "provider_config.json"),
    ...overrides,
  };
}

/** Decrypt the stored `zcodejwttoken` value with the credential secret. */
export function decryptToken(secret: string, encrypted: string): string {
  const parts = encrypted.split(":");
  const payload = parts.at(-1);
  if (payload === undefined) throw new Error("invalid encrypted credential format");
  const segments = payload.split(".");
  if (segments.length !== 3) throw new Error("invalid encrypted credential format");
  const [ivB64, tagB64, dataB64] = segments as [string, string, string];
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const data = Buffer.from(dataB64, "base64url");
  const key = createHash("sha256").update(secret).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

/** Load the decrypted token. Throws without exposing the token on failure. */
export async function loadCredentialMaterial(paths: AuthPaths): Promise<CredentialMaterial> {
  const [secretRaw, credentialsRaw] = await Promise.all([
    readFile(paths.secretFile),
    readFile(paths.credentialsFile, "utf8"),
  ]);
  // The probe feeds the raw file bytes to SHA-256; trimming would change the
  // key and fail GCM authentication. Keep the bytes exact, only reject empty.
  const secret = secretRaw.toString("utf8");
  if (secret.length === 0) throw new Error(`credential secret is empty: ${paths.secretFile}`);
  let store: Record<string, unknown>;
  try {
    store = JSON.parse(credentialsRaw) as Record<string, unknown>;
  } catch {
    throw new Error(`credentials file is not valid JSON: ${paths.credentialsFile}`);
  }
  const encrypted = store.zcodejwttoken;
  if (typeof encrypted !== "string" || encrypted.length === 0) {
    throw new Error("no zcodejwttoken in credential store");
  }
  const token = decryptToken(secret, encrypted);
  if (token.length === 0) throw new Error("decrypted credential token is empty");
  return { token, secretFile: paths.secretFile };
}

/** Revision marker the app-server expects for the builtin provider config.
 *
 * The probed format hashes the builtin config *path string* (not its
 * content): `zcode-builtin:<revision>:<sha256(path)>`, where `<revision>` is
 * read from the file's `revision` field.
 */
export function builtinRevision(builtinJson: string, builtinPath?: string): string {
  const revision = builtinRevisionNumber(builtinJson);
  const hashSource = builtinPath ?? builtinJson;
  const hash = createHash("sha256").update(hashSource).digest("hex");
  return `zcode-builtin:${revision}:${hash}`;
}

function builtinRevisionNumber(builtinJson: string): number {
  try {
    const parsed = JSON.parse(builtinJson) as { revision?: unknown };
    if (typeof parsed.revision === "number" && Number.isInteger(parsed.revision)) return parsed.revision;
  } catch {
    // Fall through to the probed default.
  }
  return 44;
}

export async function loadBuiltinRevision(paths: AuthPaths): Promise<string> {
  const raw = await readFile(paths.builtinConfigFile, "utf8");
  return builtinRevision(raw, paths.builtinConfigFile);
}

/**
 * Explicitly scoped capture proxy for the app-server child (tests only).
 *
 * Production never reads proxy or extra-CA values from the ambient
 * environment; a caller that wants capture passes this config explicitly.
 * Only a loopback `http://127.0.0.1:<port>` proxy is accepted.
 */
export interface CaptureProxyConfig {
  readonly proxyUrl: string;
  readonly caFile: string;
}

const CAPTURE_NO_PROXY = "localhost,127.0.0.1";

function captureEnv(capture: CaptureProxyConfig): Record<string, string> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(capture.proxyUrl)) {
    throw new Error(`capture proxy must be a loopback http://127.0.0.1:<port> URL: ${capture.proxyUrl}`);
  }
  if (capture.caFile.length === 0) throw new Error("capture CA file path is required");
  return {
    ZCODE_HTTP_PROXY: capture.proxyUrl,
    ZCODE_NO_PROXY: CAPTURE_NO_PROXY,
    NODE_EXTRA_CA_CERTS: capture.caFile,
  };
}

/**
 * Sanitize the environment handed to the app-server child.
 *
 * Only the fixed allowlist is copied. Proxy and extra-CA variables
 * (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`,
 * `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, ...) are never inherited from
 * `base`; capture tests opt in through the explicit `capture` config.
 */
export function sanitizedEnv(base: NodeJS.ProcessEnv, capture?: CaptureProxyConfig): Record<string, string> {
  const { PATH, HOME, LANG, LC_ALL, TMPDIR, TEMP, TMP } = base;
  const env: Record<string, string> = {};
  if (PATH !== undefined) env.PATH = PATH;
  if (HOME !== undefined) env.HOME = HOME;
  if (LANG !== undefined) env.LANG = LANG;
  if (LC_ALL !== undefined) env.LC_ALL = LC_ALL;
  if (TMPDIR !== undefined) env.TMPDIR = TMPDIR;
  const allowed = [
    "ZCODE_APP_VERSION",
    "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
    "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
    "ZCODE_CREDENTIAL_SECRET_FILE",
  ];
  for (const key of allowed) {
    const value = base[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  // Explicit isolated test-only config: a loopback capture proxy + its CA are
  // added only when the caller passes them; nothing ambient is inherited.
  if (capture !== undefined) Object.assign(env, captureEnv(capture));
  return env;
}

/** Environment for an MCP subprocess: no secrets, no proxy or extra CA. */
export function mcpEnv(base: NodeJS.ProcessEnv): Array<{ name: string; value: string }> {
  const env = sanitizedEnv(base);
  delete env.ZCODE_CREDENTIAL_SECRET_FILE;
  // Defense in depth: the MCP child never receives capture proxy/CA values,
  // even if the allowlist above ever admitted them.
  delete env.ZCODE_HTTP_PROXY;
  delete env.ZCODE_NO_PROXY;
  delete env.NODE_EXTRA_CA_CERTS;
  return Object.entries(env).map(([name, value]) => ({ name, value }));
}
