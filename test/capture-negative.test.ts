import { describe, expect, test } from "bun:test";
import {
  connectUpstreamTls,
  parseCaptureRequestFrame,
  parseModelRequestToolNames,
  startCaptureProxy,
  type CaptureProxy,
} from "./capture-proxy-fixture.js";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer, type TLSSocket } from "node:tls";
import { PassThrough } from "node:stream";

function frame(headers: string[], body = ""): Buffer {
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}`, "utf8");
}

function request(headers: string[], body = ""): Buffer {
  return frame(["POST /api/v1/zcode-plan/anthropic/v1/messages HTTP/1.1", ...headers], body);
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Open one HTTP CONNECT tunnel to the capture proxy, then TLS inside it. */
async function openCaptureTunnel(proxy: CaptureProxy): Promise<TLSSocket> {
  const url = new URL(proxy.proxyUrl);
  const ca = await readFile(proxy.caFile, "utf8");
  const raw = netConnect(Number(url.port), url.hostname);
  const response = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    const onError = (error: Error) => reject(error);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      raw.off("data", onData);
      raw.off("error", onError);
      resolve(buffer);
    };
    raw.once("error", onError);
    raw.once("connect", () => raw.write("CONNECT zcode.z.ai:443 HTTP/1.1\r\nHost: zcode.z.ai:443\r\n\r\n"));
    raw.on("data", onData);
  });
  if (!/^HTTP\/1\.1 200/.test(response)) throw new Error("capture proxy refused CONNECT");
  const secure = tlsConnect({ socket: raw, ca, servername: "zcode.z.ai", rejectUnauthorized: true });
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", resolve);
    secure.once("error", reject);
  });
  return secure;
}

async function sendUntilInvalid(proxy: CaptureProxy, bytes: Buffer): Promise<void> {
  const before = proxy.invalidCount;
  const socket = await openCaptureTunnel(proxy);
  socket.write(bytes);
  try {
    await waitFor(() => proxy.invalidCount > before, "malformed request was not counted");
  } finally {
    socket.destroy();
  }
}

describe("capture proxy framing validation", () => {
  test("starts with no records/invalid requests and removes its CA dir on close", async () => {
    const proxy = await startCaptureProxy();
    try {
      expect(proxy.invalidCount).toBe(0);
      expect(proxy.records).toEqual([]);
    } finally { await proxy.close(); }
    let exists = true;
    try { await readFile(proxy.caFile, "utf8"); } catch { exists = false; }
    expect(exists).toBe(false);
  });

  test("accepts one unambiguous request and preserves the exact body", () => {
    const body = '{"tools":[]}';
    const parsed = parseCaptureRequestFrame(request(["host: zcode.z.ai", `content-length: ${body.length}`], body));
    expect(parsed.status).toBe("request");
    if (parsed.status !== "request") throw new Error("expected request");
    expect(parsed.request.method).toBe("POST");
    expect(parsed.request.path).toBe("/api/v1/zcode-plan/anthropic/v1/messages");
    expect(parsed.request.headers["content-length"]).toBe(String(body.length));
    expect(parsed.request.body.toString("utf8")).toBe(body);
  });

  test("allows a bodyless GET without content-length", () => {
    const parsed = parseCaptureRequestFrame(frame(["GET /health HTTP/1.1", "host: zcode.z.ai"]));
    expect(parsed.status).toBe("request");
  });

  test("rejects transfer-encoding and ambiguous/duplicate lengths", () => {
    const transferEncoding = parseCaptureRequestFrame(
      request(["host: zcode.z.ai", "transfer-encoding: chunked", "content-length: 2"], "{}"),
    );
    expect(transferEncoding).toEqual({ status: "invalid", reason: "transfer-encoding is not supported" });

    for (const headers of [
      ["host: zcode.z.ai", "content-length: 2", "content-length: 2"],
      ["host: zcode.z.ai", "content-length: 2", "content-length: 3"],
      ["host: zcode.z.ai", "host: api.z.ai", "content-length: 2"],
    ]) {
      const parsed = parseCaptureRequestFrame(request(headers, "{}"));
      expect(parsed.status).toBe("invalid");
    }
  });

  test("rejects malformed or missing length and malformed HTTP framing", () => {
    const cases: Array<[Buffer, string]> = [
      [request(["host: zcode.z.ai"]), "missing content-length"],
      [request(["host: zcode.z.ai", "content-length: -1"], ""), "malformed content-length"],
      [request(["host: zcode.z.ai", "content-length: 1x"], ""), "malformed content-length"],
      [request(["host: zcode.z.ai", "content-length: 999999999"], ""), "content-length out of bounds"],
      [frame(["POST /x HTTP/1.1"]), "missing content-length"],
      [frame(["POST /x", "host: zcode.z.ai", "content-length: 0"]), "malformed request line"],
      [frame(["GET /x HTTP/1.1", "Host zcode.z.ai"]), "malformed header line"],
      [Buffer.concat([Buffer.from("x".repeat(16 * 1024 + 1))]), "header too large"],
      [request(["host: zcode.z.ai", "content-length: 2"], "{}x"), "trailing bytes after body"],
      [request(["host: zcode.z.ai", "content-length: 2"], "{"), "incomplete"],
    ];
    for (const [bytes, reason] of cases) {
      const parsed = parseCaptureRequestFrame(bytes);
      if (reason === "incomplete") {
        expect(parsed.status).toBe("incomplete");
        continue;
      }
      expect(parsed.status).toBe("invalid");
      if (parsed.status === "invalid") expect(parsed.reason).toBe(reason);
    }
  });

  test("malformed then valid leaves invalidCount > 0 (a retry cannot mask it)", async () => {
    const proxy = await startCaptureProxy({
      // TEST ONLY: no network egress; the request is recorded before forwarding.
      connectUpstream: () => new PassThrough() as unknown as TLSSocket,
    });
    try {
      await sendUntilInvalid(
        proxy,
        request(["host: zcode.z.ai", "transfer-encoding: chunked", "content-length: 2"], "{}"),
      );
      expect(proxy.invalidCount).toBe(1);
      expect(proxy.records).toEqual([]);

      // A truncated body must be counted too, even without a clean `end`.
      const truncated = await openCaptureTunnel(proxy);
      truncated.end(request(["host: zcode.z.ai", "content-length: 10"], "{}"));
      await waitFor(() => proxy.invalidCount === 2, "truncated body was not counted");
      expect(proxy.records).toEqual([]);

      const validBody = '{"tools":[]}';
      const socket = await openCaptureTunnel(proxy);
      socket.write(request(["host: zcode.z.ai", `content-length: ${validBody.length}`], validBody));
      await waitFor(() => proxy.records.length === 1, "valid retry was not recorded");
      expect(proxy.records).toEqual([{ toolNames: [], toolCount: 0 }]);
      expect(proxy.invalidCount).toBe(2);

      // A second request on the same connection is unsupported/ambiguous.
      socket.write(request(["host: zcode.z.ai", "content-length: 2"], "{}"));
      await waitFor(() => proxy.invalidCount === 3, "pipelined extra request was not counted");
      socket.destroy();
    } finally {
      await proxy.close();
    }
  });
});

describe("capture proxy upstream TLS", () => {
  test("rejects an untrusted upstream certificate even when NODE_TLS_REJECT_UNAUTHORIZED=0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-untrusted-"));
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");
    const generated = spawnSync(
      "openssl",
      ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=untrusted.invalid", "-keyout", keyFile, "-out", certFile],
      { encoding: "utf8" },
    );
    if (generated.status !== 0) throw new Error(`openssl failed: ${String(generated.stderr).slice(0, 200)}`);

    const server = createTlsServer(
      { cert: await readFile(certFile, "utf8"), key: await readFile(keyFile, "utf8") },
      (socket) => socket.end(),
    );
    server.on("tlsClientError", () => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("missing test server address");

    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        new Promise<string>((resolve) => {
          const socket = connectUpstreamTls("127.0.0.1", address.port, "untrusted.invalid");
          socket.once("secureConnect", () => { socket.destroy(); resolve("connected"); });
          socket.once("error", (error: NodeJS.ErrnoException) => {
            socket.destroy();
            resolve(`rejected:${error.code ?? error.message}`);
          });
        }),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 5_000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      expect(outcome).toMatch(/^rejected:/);
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("capture proxy request parser", () => {
  test("parser rejects invalid JSON and non-object bodies", () => {
    expect(parseModelRequestToolNames('{"not": "json"')).toBeNull();
    expect(parseModelRequestToolNames("")).toBeNull();
    expect(parseModelRequestToolNames("null")).toBeNull();
    expect(parseModelRequestToolNames("[]")).toBeNull();
    expect(parseModelRequestToolNames('"string"')).toBeNull();
    expect(parseModelRequestToolNames("42")).toBeNull();
    expect(parseModelRequestToolNames("true")).toBeNull();
  });

  test("parser accepts absent or empty tools as an exact empty catalog", () => {
    expect(parseModelRequestToolNames('{"system": "x"}')).toEqual([]);
    expect(parseModelRequestToolNames('{"tools": []}')).toEqual([]);
  });

  test("parser rejects tools that are present but not an array", () => {
    expect(parseModelRequestToolNames('{"tools": null}')).toBeNull();
    expect(parseModelRequestToolNames('{"tools": "shell"}')).toBeNull();
    expect(parseModelRequestToolNames('{"tools": {}}')).toBeNull();
    expect(parseModelRequestToolNames('{"tools": 1}')).toBeNull();
  });

  test("parser rejects malformed tool definitions instead of dropping them", () => {
    for (const body of [
      '{"tools": [null]}',
      '{"tools": [[]]}',
      '{"tools": ["shell"]}',
      '{"tools": [{}]}',
      '{"tools": [{"name": null}]}',
      '{"tools": [{"name": 123}]}',
      '{"tools": [{"name": true}]}',
      '{"tools": [{"name": ""}]}',
      '{"tools": [{"name": "   "}]}',
      '{"tools": [{"name": ["shell"]}]}',
      '{"tools": [{"name": "shell"}, null]}',
      '{"tools": [{"name": "shell"}, {}]}',
    ]) {
      expect(parseModelRequestToolNames(body)).toBeNull();
    }
  });

  test("parser returns the exact complete ordered name list", () => {
    expect(
      parseModelRequestToolNames('{"tools": [{"name":"mcp__opencode__shell"},{"name":"mcp__opencode__read"}]}'),
    ).toEqual(["mcp__opencode__shell", "mcp__opencode__read"]);
    expect(parseModelRequestToolNames(Buffer.from('{"tools": [{"name":"only"}]}'))).toEqual(["only"]);
  });
});
