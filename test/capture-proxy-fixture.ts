/**
 * Safe outbound model-request recorder (TEST FIXTURE ONLY — not published).
 *
 * This file lives under `test/` and is never shipped in `dist`/`src`.
 * Captures ONLY tool definition names + count (no method/path/host/body
 * hashes retained). It NEVER stores credentials, prompts, arguments,
 * results, headers, bodies, or response payloads.
 *
 * Loopback only (`127.0.0.1:0` ephemeral), host allowlist
 * (`zcode.z.ai`/`api.z.ai`), port constrained to 443, buffering bounded
 * (header ≤ 16 KiB, body ≤ 8 MiB, total per-connection ≤ 32 MiB),
 * upgraded sockets tracked and destroyed on `close()`, CA dir removed
 * on every startup/failure/close path via `finally`.
 *
 * Upstream TLS always verifies certificates (`rejectUnauthorized: true`),
 * even if the ambient `NODE_TLS_REJECT_UNAUTHORIZED` disables defaults.
 * One unambiguous HTTP/1.x request is accepted per connection; any
 * transfer-encoding, duplicate/ambiguous length, malformed header/body
 * framing, or truncation increments `invalidCount`.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer } from "node:http";
import { connect as tlsConnect, createServer as createTlsServer, type TLSSocket } from "node:tls";
import type { Server as TlsServer } from "node:tls";
import type { Socket } from "node:net";

export interface CaptureRecord {
  toolNames: string[];
  toolCount: number;
}

export interface CaptureProxy {
  caFile: string;
  proxyUrl: string;
  records: CaptureRecord[];
  invalidCount: number;
  close: () => Promise<void>;
}

export interface CaptureProxyOptions {
  /**
   * TEST ONLY: substitute the upstream connector. The default is
   * `connectUpstreamTls`, which always verifies the upstream certificate.
   * Tests inject a local sink to exercise framing without network egress.
   */
  connectUpstream?: (host: string, port: number) => TLSSocket;
}

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REQUEST_LINE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\/[^\s]*) (HTTP\/1\.[01])$/;
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

/**
 * Connect to the real upstream with certificate verification forced on.
 *
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` changes the process-wide default, so the
 * explicit `rejectUnauthorized: true` here is required: this fixture must
 * never silently accept an untrusted upstream certificate.
 */
export function connectUpstreamTls(
  host: string,
  port: number,
  servername: string = host,
): TLSSocket {
  return tlsConnect({ host, port, servername, rejectUnauthorized: true });
}

export interface CaptureRequestFrame {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

export type CaptureFrameResult =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "request"; request: CaptureRequestFrame };

/**
 * Strictly parse exactly one HTTP/1.x request from a capture connection.
 *
 * Framing is accepted only when it is unambiguous:
 * - one `Content-Length` with digits only and within limits;
 * - no `Transfer-Encoding`;
 * - no duplicate `Content-Length`/`Transfer-Encoding`/`Host`;
 * - a syntactically valid request line and header lines;
 * - no trailing bytes after the declared body.
 *
 * Any other framing is `invalid`. A short header/body is `incomplete` until
 * either more bytes arrive or the connection ends (callers must count an
 * incomplete stream as invalid on end).
 */
export function parseCaptureRequestFrame(buf: Buffer): CaptureFrameResult {
  const headerEnd = buf.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    if (buf.length > MAX_HEADER_BYTES) return { status: "invalid", reason: "header too large" };
    return { status: "incomplete" };
  }
  if (headerEnd > MAX_HEADER_BYTES) return { status: "invalid", reason: "header too large" };

  let headerText: string;
  try {
    headerText = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, headerEnd));
  } catch {
    return { status: "invalid", reason: "header is not valid UTF-8" };
  }
  const lines = headerText.split("\r\n");
  const requestLine = lines.shift() ?? "";
  const requestMatch = REQUEST_LINE.exec(requestLine);
  if (!requestMatch) return { status: "invalid", reason: "malformed request line" };
  const [, method, path] = requestMatch;

  const headers: Record<string, string> = {};
  const seen: Record<string, number> = {};
  for (const line of lines) {
    if (line.length === 0) return { status: "invalid", reason: "empty header line" };
    const colon = line.indexOf(":");
    if (colon <= 0) return { status: "invalid", reason: "malformed header line" };
    const name = line.slice(0, colon);
    if (!TOKEN.test(name)) return { status: "invalid", reason: "malformed header name" };
    const value = line.slice(colon + 1).trim();
    if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(value)) {
      return { status: "invalid", reason: "control character in header value" };
    }
    const lower = name.toLowerCase();
    seen[lower] = (seen[lower] ?? 0) + 1;
    if (seen[lower] > 1 && (lower === "content-length" || lower === "transfer-encoding" || lower === "host")) {
      return { status: "invalid", reason: `duplicate ${lower}` };
    }
    headers[lower] = value;
  }

  if ("transfer-encoding" in headers) {
    return { status: "invalid", reason: "transfer-encoding is not supported" };
  }

  const lengthCount = seen["content-length"] ?? 0;
  let bodyLength = 0;
  if (lengthCount === 1) {
    const raw = headers["content-length"];
    if (!/^[0-9]+$/.test(raw)) return { status: "invalid", reason: "malformed content-length" };
    bodyLength = Number(raw);
    if (!Number.isSafeInteger(bodyLength) || bodyLength > MAX_BODY_BYTES) {
      return { status: "invalid", reason: "content-length out of bounds" };
    }
  } else if (lengthCount > 1) {
    return { status: "invalid", reason: "duplicate content-length" };
  } else if (BODY_METHODS.has(method)) {
    return { status: "invalid", reason: "missing content-length" };
  }

  const bodyStart = headerEnd + 4;
  if (bodyStart + bodyLength > MAX_TOTAL_BYTES) {
    return { status: "invalid", reason: "request exceeds total byte limit" };
  }
  if (buf.length < bodyStart + bodyLength) return { status: "incomplete" };
  if (buf.length > bodyStart + bodyLength) {
    return { status: "invalid", reason: "trailing bytes after body" };
  }
  return {
    status: "request",
    request: {
      method,
      path,
      headers,
      body: buf.subarray(bodyStart, bodyStart + bodyLength),
    },
  };
}

function openssl(args: string[]): void {
  const r = spawnSync("openssl", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl failed: ${String(r.stderr).slice(0, 400)}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a model request body into the complete ordered tool-name list.
 *
 * Returns `null` (invalid request; never partially recorded) when:
 * - the body is not valid JSON, or is not a JSON object;
 * - `tools` is present but is not an array;
 * - any tool definition is not an object, or lacks a non-empty string
 *   `name`.
 *
 * A request without a `tools` key, or with `tools: []`, is a valid empty
 * catalog. Names are never filtered or padded: the returned array is the
 * exact, complete catalog observed on the wire.
 */
export function parseModelRequestToolNames(body: Buffer | string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (!("tools" in parsed)) return [];
  const tools = parsed.tools;
  if (!Array.isArray(tools)) return null;
  const names: string[] = [];
  for (const tool of tools) {
    if (!isRecord(tool)) return null;
    const name = tool.name;
    if (typeof name !== "string" || name.trim().length === 0) return null;
    names.push(name);
  }
  return names;
}

export async function startCaptureProxy(options: CaptureProxyOptions = {}): Promise<CaptureProxy> {
  const connectUpstream = options.connectUpstream ?? connectUpstreamTls;
  const dir = await mkdtemp(join(tmpdir(), "zcode-capture-"));
  chmodSync(dir, 0o700);
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    const caCert = join(dir, "ca-cert.pem");
    const caKey = join(dir, "ca-key.pem");
    openssl(["genrsa", "-out", caKey, "2048"]);
    openssl(["req", "-new", "-x509", "-key", caKey, "-out", caCert, "-days", "2", "-subj", "/CN=opencode-zcode-capture-ca"]);

    const leafDir = join(dir, "leaf");
    mkdirSync(leafDir, { mode: 0o700 });
    const leafKey = join(leafDir, "key.pem");
    const leafCert = join(leafDir, "cert.pem");
    const leafCsr = join(leafDir, "leaf.csr");
    const leafExt = join(leafDir, "ext.cnf");
    writeFileSync(leafExt, "subjectAltName=DNS:zcode.z.ai,DNS:api.z.ai\n");
    openssl(["genrsa", "-out", leafKey, "2048"]);
    openssl(["req", "-new", "-key", leafKey, "-out", leafCsr, "-subj", "/CN=zcode.z.ai"]);
    openssl(["x509", "-req", "-in", leafCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", leafCert, "-days", "2", "-extfile", leafExt]);

    const certPem = await readFile(leafCert, "utf8");
    const keyPem = await readFile(leafKey, "utf8");

    const records: CaptureRecord[] = [];
    let invalidCount = 0;
    const sockets = new Set<Socket>();

    // No `tools` key is a valid empty-catalog request (zero definitions);
    // malformed JSON/objects/tool definitions are rejected as a whole.
    const parseToolNames = parseModelRequestToolNames;

    const server = createHttpServer((_req, res) => {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("CONNECT required");
    });

    server.on("connect", (req, clientSocket: Socket) => {
      sockets.add(clientSocket);
      const target = req.url ?? "";
      const [host, portStr] = target.split(":");
      const port = Number(portStr ?? "443");
      if (!host || (host !== "zcode.z.ai" && host !== "api.z.ai") || port !== 443) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        sockets.delete(clientSocket);
        return;
      }
      clientSocket.write("HTTP/1.1 200 OK\r\n\r\n");
      const tlsServer: TlsServer = createTlsServer({ cert: certPem, key: keyPem }, (tlsSocket: TLSSocket) => {
        sockets.add(tlsSocket as unknown as Socket);
        let buf = Buffer.alloc(0);
        let settled = false;
        let forwarded = false;
        let total = 0;

        const invalid = () => {
          if (settled) return;
          settled = true;
          invalidCount++;
          tlsSocket.destroy();
        };

        const forward = (request: CaptureRequestFrame) => {
          const { method, path, headers, body } = request;
          const fwdHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(headers)) {
            if (k === "host" || k === "connection" || k === "content-length" || k === "authorization") continue;
            fwdHeaders[k] = v;
          }
          if (headers.authorization) fwdHeaders.authorization = headers.authorization;
          if (body.length) fwdHeaders["content-length"] = String(body.length);
          const upstream = connectUpstream(host, port);
          sockets.add(upstream as unknown as Socket);
          upstream.once("close", () => sockets.delete(upstream as unknown as Socket));
          upstream.on("data", (d: Buffer) => tlsSocket.write(d));
          upstream.on("end", () => tlsSocket.end());
          upstream.on("error", () => tlsSocket.destroy());
          tlsSocket.on("error", () => upstream.destroy());
          const out = [
            `${method} ${path} HTTP/1.1`,
            `host: ${host}`,
            ...Object.entries(fwdHeaders).map(([k, v]) => `${k}: ${v}`),
            "connection: close",
            "",
            "",
          ].join("\r\n");
          upstream.write(out);
          if (body.length) upstream.write(body);
        };

        tlsSocket.on("data", (chunk: Buffer) => {
          if (settled) {
            // More application bytes after the single accepted request (for
            // example a pipelined retry) are ambiguous: count and drop them.
            if (forwarded) {
              forwarded = false;
              invalidCount++;
              tlsSocket.destroy();
            }
            return;
          }
          total += chunk.length;
          if (total > MAX_TOTAL_BYTES) { invalid(); return; }
          buf = Buffer.concat([buf, chunk]);
          const result = parseCaptureRequestFrame(buf);
          if (result.status === "invalid") { invalid(); return; }
          if (result.status === "incomplete") return;

          const { method, path, body } = result.request;
          // Only POST requests to messages endpoints are model requests.
          // Other methods/paths (token refresh etc.) are forwarded without
          // recording, but only after their framing passed the same checks.
          const isModelRequest = method === "POST" && /\/messages($|\?)/.test(path);
          if (isModelRequest) {
            const toolNames = parseToolNames(body);
            if (toolNames === null) {
              // Invalid JSON, a non-object body, a non-array `tools`, or any
              // malformed tool definition is rejected as a whole.
              invalid();
              return;
            }
            records.push({ toolNames, toolCount: toolNames.length });
          }
          settled = true;
          forwarded = true;
          forward(result.request);
        });

        tlsSocket.on("end", () => {
          if (settled) return;
          if (buf.length > 0) invalid();
          else settled = true;
        });
        tlsSocket.on("error", () => {
          if (!settled && buf.length > 0) invalid();
        });
        tlsSocket.once("close", () => {
          // A reset/abrupt close with a partial request is a framing failure
          // even when no `end` event was delivered.
          if (!settled && buf.length > 0) invalid();
          sockets.delete(tlsSocket as unknown as Socket);
        });
      });
      tlsServer.on("error", () => undefined);
      tlsServer.emit("connection", clientSocket);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    return {
      caFile: caCert,
      proxyUrl: `http://127.0.0.1:${port}`,
      records,
      get invalidCount() { return invalidCount; },
      close: async () => {
        for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
        sockets.clear();
        await new Promise<void>((r) => server.close(() => r()));
        await cleanup();
      },
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
