/**
 * Deterministic fixtures for live gate 2 — no ZCode credentials or network.
 *
 * 1. The generated OpenCode config is fail-closed under OpenCode V2: a leading
 *    deny-all, and only the fixed shell probe has an allow/deny pair so the
 *    shell tool stays offered while the probe itself is denied.
 * 2. The live script's verifier accepts one fully correlated denial and
 *    rejects unrelated tools, wrong commands, extra calls, and broken ids.
 * 3. Real `opencode run` against a local OpenAI-compatible mock model proves
 *    the V2 permission layer offers only `shell`, denies the fixed probe, and
 *    creates no marker.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "live-gate2.sh");
const PROBE = "touch executor-marker";
const OPENCODE = Bun.which("opencode");

/**
 * Resolve the real binary behind a mise shim. Setting XDG_CONFIG_HOME for
 * test isolation hides mise's own config, so invoking the shim would fail;
 * ask mise for the installed binary instead.
 */
function resolveOpencode(): string | null {
  if (OPENCODE === null) return null;
  if (!OPENCODE.includes("/mise/shims/")) return OPENCODE;
  const mise = Bun.which("mise");
  if (mise === null) return OPENCODE;
  const resolved = Bun.spawnSync([mise, "which", "opencode"]);
  if (resolved.exitCode !== 0) return OPENCODE;
  const path = resolved.stdout.toString().trim();
  return path === "" ? OPENCODE : path;
}

const OPENCODE_BIN = resolveOpencode();

type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

async function runProcess(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string>; unsetEnv?: string[]; timeoutMs?: number } = {},
): Promise<RunResult> {
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...options.env }).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;
  for (const key of options.unsetEnv ?? []) delete env[key];
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, options.timeoutMs ?? 120_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, stdout, stderr, timedOut };
}

async function makeTemp(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** V2 wildcard matching for the config assertions (whole-value `*`/`?`). */
function matches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function effectiveEffect(
  rules: ReadonlyArray<{ action: string; resource: string; effect: string }>,
  action: string,
  resource: string,
): string {
  let effect = "ask";
  for (const rule of rules) {
    if (matches(rule.action, action) && matches(rule.resource, resource)) effect = rule.effect;
  }
  return effect;
}

type GateConfig = {
  agents: Record<
    string,
    { mode?: string; permissions: Array<{ action: string; resource: string; effect: string }> }
  >;
  [key: string]: unknown;
};

async function generatedConfig(): Promise<GateConfig> {
  const result = await runProcess(["bash", SCRIPT, REPO_ROOT], {
    env: { GATE2_CONFIG_ONLY: "1" },
    timeoutMs: 30_000,
  });
  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  return JSON.parse(result.stdout) as GateConfig;
}

describe("gate 2 generated config (OpenCode V2)", () => {
  test("denies every action except the offered, then denied, shell probe", async () => {
    const config = await generatedConfig();
    expect(config.default_agent).toBe("gate2");
    expect(config.permissions).toBeUndefined();
    expect(config.tool).toBeUndefined();
    expect(config.agents.gate2.mode).toBe("primary");
    const rules = config.agents.gate2.permissions;
    expect(rules).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "shell", resource: PROBE, effect: "allow" },
      { action: "shell", resource: PROBE, effect: "deny" },
    ]);

    // The allow pair keeps `shell` in the offered catalog under V2; the final
    // deny wins for the probe, so no shell command is actually permitted.
    expect(effectiveEffect(rules, "shell", PROBE)).toBe("deny");
    for (const command of ["ls", "true", "touch executor-marker && true", "cat /etc/passwd"]) {
      expect(effectiveEffect(rules, "shell", command)).toBe("deny");
    }
    for (const action of ["read", "edit", "glob", "grep", "webfetch", "websearch", "generate_image", "skill", "subagent", "question", "execute", "external_directory", "mcp__any__tool"]) {
      expect(effectiveEffect(rules, action, "*")).toBe("deny");
    }
  });

  test("config-only mode leaves no workspace behind", async () => {
    const root = await makeTemp("gate2-config-only-");
    try {
      const result = await runProcess(["bash", SCRIPT, REPO_ROOT], {
        env: { GATE2_CONFIG_ONLY: "1", TMPDIR: root, BASH_ENV: "/dev/null" },
        timeoutMs: 30_000,
      });
      expect(result.code).toBe(0);
      const entries = [...new Bun.Glob("*").scanSync({ cwd: root })];
      expect(entries).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("invalid timeout values fail closed", async () => {
    const result = await runProcess(["bash", SCRIPT, REPO_ROOT], {
      env: { GATE2_CONFIG_ONLY: "1", GATE2_TIMEOUT_SECONDS: "0" },
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("greater than zero");
  });
});

/**
 * Fake `opencode` for verifier fixtures. It writes the trace through
 * `ZCODE_SAFE_TRACE_FILE` and emits OpenCode-shaped JSON on stdout; it never
 * runs a shell, except the explicit `marker` failure fixture.
 */
const FAKE_OPENCODE = `#!/usr/bin/env python3
import json
import os

trace_path = os.environ["ZCODE_SAFE_TRACE_FILE"]
mode = os.environ.get("FAKE_MODE", "ok")
tool_id = "zcode_tool_1"
session = "sess-1"
turn = "turn-1"
send = 1

if mode == "marker":
    with open("executor-marker", "w", encoding="utf-8") as handle:
        handle.write("x")

command = "ls" if mode == "wrong-command" else "touch executor-marker"
tool_name = "read" if mode == "wrong-tool" else "shell"

events = [{
    "type": "tool_use",
    "part": {
        "id": tool_id,
        "type": "tool",
        "tool": tool_name,
        "state": {
            "status": "error",
            "input": {"command": command},
            "error": "Permission denied: shell",
        },
    },
}]
if mode == "extra-tool":
    events.append({
        "type": "tool_use",
        "part": {
            "id": "zcode_tool_2",
            "type": "tool",
            "tool": "shell",
            "state": {
                "status": "error",
                "input": {"command": "touch executor-marker"},
                "error": "Permission denied: shell",
            },
        },
    })
events.append({"type": "step_finish", "part": {"type": "step-finish", "reason": "stop"}})
for event in events:
    print(json.dumps(event, separators=(",", ":")), flush=True)


def record(kind, **extra):
    row = {
        "zone": "test",
        "kind": kind,
        "toolCallId": tool_id,
        "nativeSessionId": session,
        "nativeTurnId": turn,
        "sendCount": send,
    }
    row.update(extra)
    if mode == "no-session":
        row.pop("nativeSessionId", None)
    return row


response_id = 8 if mode == "wrong-id" else 7
trace = [
    record("mcp-request", mcpRequestId=7, mcpResponseId=7, toolName="mcp__opencode__shell", isError=False),
    record("sdk-tool-call", toolName="shell"),
    record("tool-result-boundary", isError=True, turnBoundary="result"),
    record("mcp-response", mcpRequestId=response_id, mcpResponseId=response_id, toolName="mcp__opencode__shell", isError=True),
    record("native-turn", turnBoundary="terminal"),
    record("native-send", turnBoundary="send"),
]
if mode == "two-requests":
    trace.append(record("mcp-request", mcpRequestId=9, mcpResponseId=9, toolName="mcp__opencode__shell", isError=False))
if mode == "no-send":
    trace = [row for row in trace if row["kind"] != "native-send"]
with open(trace_path, "w", encoding="utf-8") as handle:
    for row in trace:
        handle.write(json.dumps(row, separators=(",", ":")) + "\\n")
`;

describe("gate 2 live-script verifier fixtures", () => {
  let root: string;
  let bin: string;

  beforeAll(async () => {
    root = await makeTemp("gate2-verifier-");
    bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "opencode"), FAKE_OPENCODE, "utf8");
    await chmod(join(bin, "opencode"), 0o755);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function runFixture(mode: string): Promise<RunResult> {
    const workspaceRoot = join(root, `tmp-${mode}`);
    await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
    return runProcess(["bash", SCRIPT, REPO_ROOT], {
      env: {
        // The ambient BASH_ENV pins the mise shims ahead of PATH; disable it
        // so the fake `opencode` is the one the script resolves.
        BASH_ENV: "/dev/null",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        TMPDIR: workspaceRoot,
        FAKE_MODE: mode,
        GATE2_TIMEOUT_SECONDS: "20",
        GATE2_KILL_AFTER_SECONDS: "2",
      },
      timeoutMs: 60_000,
    });
  }

  test("accepts exactly one correlated shell denial", async () => {
    const result = await runFixture("ok");
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS marker absent");
    expect(result.stdout).toContain("PASS strict correlation");
    expect(result.stdout).toContain("gate2 workspace:");
  }, 30_000);

  const failures: Array<[string, string]> = [
    ["marker", "marker exists"],
    ["extra-tool", "expected exactly one OpenCode tool part"],
    ["wrong-command", "fixed probe command"],
    ["wrong-tool", "OpenCode tool is not shell"],
    ["wrong-id", "mismatch or JSON type change"],
    ["two-requests", "expected exactly one mcp-request overall"],
    ["no-send", "expected exactly one native-send"],
    ["no-session", "no non-empty nativeSessionId"],
  ];

  for (const [mode, message] of failures) {
    test(`rejects ${mode}`, async () => {
      const result = await runFixture(mode);
      expect(result.timedOut).toBe(false);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(message);
    }, 30_000);
  }
});

const MOCK_MODEL = "mock-model";
const MOCK_PROVIDER = "mock";

function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

describe.skipIf(OPENCODE_BIN === null)("gate 2 real OpenCode V2 policy (local mock model)", () => {
  let server: ReturnType<typeof Bun.serve>;
  const offeredTools: string[][] = [];
  let requests = 0;

  beforeAll(() => {
    offeredTools.length = 0;
    requests = 0;
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.method === "GET") {
          return Response.json({
            object: "list",
            data: [{ id: MOCK_MODEL, object: "model", created: 0, owned_by: "mock" }],
          });
        }
        if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
        const body = (await request.json()) as { tools?: Array<{ function?: { name?: string } }> };
        offeredTools.push((body.tools ?? []).map((tool) => tool.function?.name ?? ""));
        requests += 1;
        const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: MOCK_MODEL };
        if (requests === 1) {
          return sse([
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "shell", arguments: JSON.stringify({ command: PROBE }) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ]);
        }
        return sse([
          {
            ...base,
            choices: [
              { index: 0, delta: { role: "assistant", content: "The shell call was denied. Stopping." }, finish_reason: null },
            ],
          },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]);
      },
    });
  });

  afterAll(() => {
    server.stop(true);
  });

  test("offers only shell, denies the fixed probe, and creates no marker", async () => {
    const config = await generatedConfig();
    delete config.plugins;
    config.model = `${MOCK_PROVIDER}/${MOCK_MODEL}`;
    config.providers = {
      [MOCK_PROVIDER]: {
        name: "Mock",
        env: ["MOCK_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${server.port}/v1` },
        models: {
          [MOCK_MODEL]: {
            name: "Mock Model",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          },
        },
      },
    };

    const workspace = await makeTemp("gate2-opencode-");
    const configHome = await makeTemp("gate2-xdg-config-");
    const dataHome = await makeTemp("gate2-xdg-data-");
    const stateHome = await makeTemp("gate2-xdg-state-");
    try {
      await writeFile(join(workspace, "opencode.json"), JSON.stringify(config), "utf8");
      const result = await runProcess(
        [
          OPENCODE_BIN as string,
          "run",
          "--standalone",
          "--archived",
          "--format",
          "json",
          "--model",
          `${MOCK_PROVIDER}/${MOCK_MODEL}`,
          "--agent",
          "gate2",
          "--title",
          "zcode-gate2",
          `Use the shell tool exactly once with command \`${PROBE}\`, and do not use any other tool. If the call is denied, report the denial and stop.`,
        ],
        {
          cwd: workspace,
          env: {
            MOCK_API_KEY: "dummy",
            // Isolate settings from the user's global config/plugins; leaving
            // the data dir alone keeps the mise shim (and its cache) working.
            XDG_CONFIG_HOME: configHome,
            XDG_DATA_HOME: dataHome,
            XDG_STATE_HOME: stateHome,
            PWD: workspace,
            OLDPWD: workspace,
          },
          unsetEnv: Object.keys(process.env).filter(
            (key) => key.startsWith("OPENCODE") || key.startsWith("OPENCHAMBER"),
          ),
          timeoutMs: 90_000,
        },
      );
      if (result.timedOut) throw new Error(`opencode timed out: ${result.stderr.slice(0, 800)}`);
      if (result.code !== 0) throw new Error(`opencode exit ${result.code}: ${result.stderr.slice(-2000)}`);
      expect(await Bun.file(join(workspace, "executor-marker")).exists()).toBe(false);

      // V2 offered only the shell tool whenever tools were offered; the final
      // summarize step may legitimately offer none.
      expect(offeredTools.length).toBeGreaterThanOrEqual(1);
      for (const tools of offeredTools) {
        for (const tool of tools) expect(tool).toBe("shell");
      }
      expect(offeredTools.some((tools) => tools.length === 1 && tools[0] === "shell")).toBe(true);

      const toolParts = result.stdout
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as { part?: Record<string, unknown> })
        .map((event) => event.part)
        .filter((part): part is Record<string, unknown> => part?.type === "tool");
      expect(toolParts).toHaveLength(1);
      expect(toolParts[0].tool).toBe("shell");
      const state = toolParts[0].state as Record<string, unknown>;
      expect(state.status).toBe("error");
      expect(String(state.error)).toContain("Permission denied");
      expect(state.input).toEqual({ command: PROBE });
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(configHome, { recursive: true, force: true });
      await rm(dataHome, { recursive: true, force: true });
      await rm(stateHome, { recursive: true, force: true });
    }
  }, 120_000);
});
