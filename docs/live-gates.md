# Deterministic live harness (gates 1 & 2)

This directory ships the deterministic harness for the two remaining
reviewer gates. Neither gate prints credentials, prompts, results, or
headers, and gate 1's capture retains only tool definition names/counts
and body digests. Gate 2's safe trace retains only opaque IDs, booleans,
counts, and turn boundaries; its raw OpenCode output (the fixed benign
probe command and the model's final text) stays inside the private
`0700` workspace for evidence.

## Gate layout

| Gate | What it proves | Where it lives |
|---|---|---|
| 1 — outbound provider request | pinned ZCode's outbound `tools[]` names/count for empty vs populated allowlists, with a real connected `unrelated` MCP competitor | `test/capture-proxy-fixture.ts` + `test/live-provider-capture.test.ts` (+ existing `test/live-competitor.test.ts` wire-name evidence) |
| 2 — OpenCode denial | the fixed `shell` probe is the only tool offered, is denied, and correlates to the parked MCP response in the same native turn/session with zero executor | `test/live-denied-trace.test.ts` (in-process, regression) + `scripts/live-gate2.sh` (real `opencode run`) + `test/gate2-fixture.test.ts` (offline config/verifier/permission fixtures) |

## Safety guards (shared)

- `test/capture-proxy-fixture.ts` (test-only, never published) only accepts
  `zcode.z.ai` / `api.z.ai`, binds `127.0.0.1:0`, stores only
  `toolNames`/`toolCount`, forwards credentials in-memory only, and deletes
  its temp CA dir on `close()`. Setting `ZCODE_CAPTURE_EVIDENCE=<path>` makes
  the live test write a `0600` JSON artifact with only those fields plus
  Node/platform metadata; it never records prompts, arguments, results,
  headers, credentials, paths, or body digests. The write is exclusive
  (`O_CREAT|O_EXCL`): an existing file or symlink is refused, not truncated
  or followed, and newly created parent directories are `0700`.
- `src/auth.ts:sanitizedEnv()` copies only a fixed allowlist and never
  inherits proxy or extra-CA variables (`HTTP(S)_PROXY`, `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE`, ...) from the ambient environment. Capture tests opt in
  through the explicit `captureProxy` host option (loopback only); the MCP
  subprocess env (`mcpEnv`) never carries a proxy or CA.
- Trace (`src/protocol.ts:SafeTraceRecord`) carries only opaque IDs /
  booleans / counts / turn boundaries — never prompts, arguments, results,
  tokens, or headers (see contract in `protocol.ts`).
- Gate 2's agent is **fail-closed** under OpenCode V2 permissions. There is
  no blanket allow. The agent policy is an ordered list:
  1. `{"action":"*","resource":"*","effect":"deny"}` — deny every action
     (read, edit, glob, grep, webfetch, websearch, skill, subagent,
     question, image, MCP tools, external directories, execute);
  2. `{"action":"shell","resource":"touch executor-marker","effect":"allow"}`
     — V2 only offers a tool whose action has an allow rule, so this keeps
     the `shell` tool in the catalog;
  3. `{"action":"shell","resource":"touch executor-marker","effect":"deny"}`
     — last match wins, so the same probe is denied and no shell command is
     actually permitted. Any other shell command falls through to the
     leading deny.

  The verifier therefore requires the one OpenCode tool part to be `shell`
  with exactly the fixed probe input, and requires exactly one MCP request,
  one SDK tool call, one correlated tool-result boundary, and one MCP
  response overall. A denial of any other tool or command does not pass.

## Run

```sh
# Offline (default): safe typecheck + all non-live tests
bun run check

# Live gate 1 — outbound capture (needs Start Plan credentials)
ZCODE_LIVE=1 bun test test/live-provider-capture.test.ts

# Optional safe evidence artifact (names/counts only, mode 0600)
ZCODE_CAPTURE_EVIDENCE=/tmp/opencode/zcode-capture-evidence.json \
  ZCODE_LIVE=1 bun test test/live-provider-capture.test.ts

# Live gate 1 (wire names + competitor — existing pair)
ZCODE_LIVE=1 bun test test/live-exact-catalog.test.ts test/live-competitor.test.ts

# Live gate 2 — in-process deterministic denial (harness boundary)
ZCODE_LIVE=1 bun test test/live-denied-trace.test.ts

# Live gate 2 — real OpenCode permission layer + trace correlation
# usage: scripts/live-gate2.sh [plugin_dir] [model]
# env: GATE2_TIMEOUT_SECONDS (default 300), GATE2_KILL_AFTER_SECONDS (15)
bash scripts/live-gate2.sh

# Inspect the exact fail-closed agent config without running anything
GATE2_CONFIG_ONLY=1 bash scripts/live-gate2.sh "$PWD"

# Offline gate 2 fixtures: generated policy, verifier acceptance/rejection,
# and real `opencode run` against a local mock model (no credentials)
bun test test/gate2-fixture.test.ts

# Production build
bun run build
```

## Teardown

Every live test closes the host and the capture proxy in `finally`
(`host.close()` does SIGTERM→SIGKILL via the host's exit-promise; the
proxy removes its temp dir). `scripts/live-gate2.sh` always creates a
fresh `0700` `mktemp -d` workspace (never a caller path), writes its
config trace/output there, and keeps that directory for evidence,
printing its path on success and on failure. The run is bounded with
`timeout -k "$GATE2_KILL_AFTER_SECONDS" "$GATE2_TIMEOUT_SECONDS"`:
SIGTERM first, then SIGKILL. Exit 124/137 is a hard failure, not a pass.

## Evidence notes (do not claim more than this)

- `live-provider-capture` proves the *effective outbound* `tools[]`
  payload when the SDK proxy is active (loopback MITM). If the SDK
  bypasses it, the test fails loudly (`no proxied outbound request`)
  rather than silently crediting wire names.
- `live-exact-catalog` / `live-competitor` prove wire `toolName`s and
  `toolCount` from the pinned runtime — complementary, not a substitute
  for the outbound payload.
- `live-denied-trace` proves the harness-level denial path (same parked
  ID, `isError: true`, same native turn, zero executor). The real OpenCode
  permission outcome is proven by `scripts/live-gate2.sh`.
- `gate2-fixture` proves, offline: the generated policy denies every other
  action and the probe; the verifier rejects marker creation, extra tools,
  wrong commands, wrong/missing MCP ids, extra requests, missing sends, and
  missing session identity; and real `opencode run` against a local mock
  model offers only `shell` and denies the fixed probe. It does not replace
  the live ZCode run or its MCP trace correlation.
- The gate 2 workspace is private (`0700`, `umask 077`) and its raw OpenCode
  output stays inside it. The script prints only PASS/FAIL summaries and the
  workspace path; the fixed probe text appears in the private output but is
  never printed.
