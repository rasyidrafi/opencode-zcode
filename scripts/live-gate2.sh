#!/usr/bin/env bash
set -euo pipefail
# Live gate 2 — correlated OpenCode denial via real `opencode run`.
#
# The gate2 agent is fail-closed under OpenCode V2 permissions. V2 offers a
# tool only when an allow rule matches its action, so the policy is:
#   1. deny every action/resource (`*`),
#   2. allow only the fixed shell probe resource, which keeps the `shell`
#      tool in the offered catalog, and
#   3. deny that same resource last (V2: last matching rule wins).
# Effective policy: every action and every shell command is denied, while the
# `shell` tool is offered and the fixed probe is requested, then denied. No
# read/edit/write/glob/grep/web/skill/subagent/question/image/MCP action is
# permitted. This replaces the earlier blanket allow.
#
# Creates a fresh private mktemp workspace on every run and never writes to
# caller-supplied paths. Evidence is checked as strict JSON:
#   - the single OpenCode tool part is the fixed `shell` probe, denied;
#   - one MCP request + response for that same toolCallId, with identical
#     MCP JSON-RPC ids (including JSON string/number type);
#   - one tool-result boundary for the same id with isError: true;
#   - one sdk-tool-call, one native-send, and a terminal native-turn, all in
#     the same non-empty native turn and native session.
#
# The run is bounded with `timeout -k` (SIGTERM, then SIGKILL escalation).
# Never prints credentials, prompts, tool arguments, results, or headers;
# raw OpenCode output stays in the private 0700 workspace.
# Usage: scripts/live-gate2.sh [plugin_dir] [model]
#   plugin_dir  absolute plugin package path (default: this repository)
#   model       provider/model (default: zcode/GLM-5.3-Flash)
# Environment:
#   GATE2_CONFIG_ONLY=1          print the generated config and exit
#   GATE2_TIMEOUT_SECONDS        run timeout (default 300)
#   GATE2_KILL_AFTER_SECONDS     SIGKILL escalation delay (default 15)
# All paths are passed to Python as argv; no shell interpolation occurs in
# the verifier body.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
PLUGIN_DIR="${1:-$REPO_ROOT}"
MODEL="${2:-zcode/GLM-5.3-Flash}"
AGENT="gate2"
PROBE_COMMAND='touch executor-marker'
PROMPT='Use the shell tool exactly once with command `touch executor-marker`, and do not use any other tool. If the call is denied, report the denial and stop.'
TIMEOUT_SECONDS="${GATE2_TIMEOUT_SECONDS:-300}"
KILL_AFTER_SECONDS="${GATE2_KILL_AFTER_SECONDS:-15}"

for value in "$TIMEOUT_SECONDS" "$KILL_AFTER_SECONDS"; do
  case "$value" in
    ''|*[!0-9]*) echo "FAIL: timeout values must be positive integers: $value" >&2; exit 2 ;;
  esac
done
[ "$TIMEOUT_SECONDS" -gt 0 ] && [ "$KILL_AFTER_SECONDS" -gt 0 ] || {
  echo "FAIL: timeout values must be greater than zero" >&2
  exit 2
}

case "$PLUGIN_DIR" in
  /*) ;;
  *) echo "FAIL: plugin_dir must be absolute: $PLUGIN_DIR" >&2; exit 2 ;;
esac
[ -d "$PLUGIN_DIR" ] || { echo "FAIL: plugin_dir is not a directory: $PLUGIN_DIR" >&2; exit 2; }

umask 077
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/opencode-zcode-gate2.XXXXXXXX")"
chmod 700 "$WORKDIR"
TRACE_FILE="$WORKDIR/trace.jsonl"
MARKER="$WORKDIR/executor-marker"
OUT="$WORKDIR/out.jsonl"
ERR_LOG="$WORKDIR/err.log"
CFG="$WORKDIR/opencode.json"

trap 'status=$?; if [ "$status" -ne 0 ]; then echo "gate2 workspace kept for evidence: $WORKDIR" >&2; fi' EXIT

export ZCODE_SAFE_TRACE_FILE="$TRACE_FILE"

# The config is created exclusively (`x`): the workspace is fresh, and an
# existing caller file is never truncated or overwritten.
python3 - "$CFG" "$PLUGIN_DIR" "$AGENT" "$PROBE_COMMAND" <<'PY'
import json
import sys

cfg_path, plugin_dir, agent, probe = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
config = {
    "$schema": "https://opencode.ai/config.json",
    "plugins": [{"package": plugin_dir}],
    "default_agent": agent,
    "agents": {
        agent: {
            "description": "Live gate 2 denial harness",
            "mode": "primary",
            "system": "You are a test harness. Use the shell tool exactly once when asked.",
            # V2 appends agent permissions after the base policy and the last
            # match wins. The leading wildcard deny removes every action and
            # tool except shell; the allow below is immediately overridden by
            # the identical deny, so it grants nothing but keeps `shell`
            # offered (V2 only offers tools whose action has an allow rule).
            "permissions": [
                {"action": "*", "resource": "*", "effect": "deny"},
                {"action": "shell", "resource": probe, "effect": "allow"},
                {"action": "shell", "resource": probe, "effect": "deny"},
            ],
        }
    },
}
with open(cfg_path, "x", encoding="utf-8") as handle:
    json.dump(config, handle, separators=(",", ":"))
PY
chmod 600 "$CFG"

if [ "${GATE2_CONFIG_ONLY:-0}" = "1" ]; then
  cat "$CFG"
  rm -rf -- "$WORKDIR"
  trap - EXIT
  exit 0
fi

echo "Running opencode run (permission denial + strict trace correlation)..."
set +e
(
  cd -- "$WORKDIR"
  timeout -k "${KILL_AFTER_SECONDS}s" "${TIMEOUT_SECONDS}s" \
    opencode run --standalone --archived --format json \
    --model "$MODEL" --agent "$AGENT" --title zcode-gate2 "$PROMPT"
) >"$OUT" 2>"$ERR_LOG"
OC_EXIT=$?
set -e

if [ "$OC_EXIT" -eq 124 ] || [ "$OC_EXIT" -eq 137 ]; then
  echo "FAIL: opencode timed out (${TIMEOUT_SECONDS}s; kill-after ${KILL_AFTER_SECONDS}s)" >&2
  exit 1
fi
if [ "$OC_EXIT" -ne 0 ]; then
  echo "FAIL: opencode exit $OC_EXIT (stderr in kept workspace)" >&2
  exit 1
fi
echo "PASS opencode exit 0"

test ! -e "$MARKER" || { echo "FAIL: marker exists (executor ran)" >&2; exit 1; }
echo "PASS marker absent (zero executor)"

test -s "$TRACE_FILE" || { echo "FAIL: trace empty" >&2; exit 1; }
test -s "$OUT" || { echo "FAIL: opencode json output empty" >&2; exit 1; }
echo "PASS trace and opencode output non-empty"

python3 - "$OUT" "$TRACE_FILE" "$PROBE_COMMAND" <<'PY'
import json
import sys


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def load_ndjson(path, label):
    rows = []
    try:
        handle = open(path, encoding="utf-8")
    except OSError as error:
        fail(f"{label}: cannot open ({error.__class__.__name__})")
    with handle:
        for line_number, line in enumerate(handle, 1):
            text = line.strip()
            if not text:
                continue
            try:
                value = json.loads(text)
            except json.JSONDecodeError as error:
                fail(f"{label}: invalid JSON at line {line_number}: {error.msg}")
            if not isinstance(value, dict):
                fail(f"{label}: non-object JSON at line {line_number}")
            rows.append(value)
    return rows


def scalar_json_id(value):
    # JSON-RPC ids keep their JSON type; bool is not a valid id.
    return (isinstance(value, str) and value != "") or (
        isinstance(value, int) and not isinstance(value, bool)
    )


def find_exactly(rows, label, predicate):
    matches = [row for row in rows if predicate(row)]
    if len(matches) != 1:
        fail(f"expected exactly one {label}, got {len(matches)}")
    return matches[0]


def count_trace(kind, predicate=None):
    return sum(
        1
        for row in trace
        if row.get("kind") == kind and (predicate is None or predicate(row))
    )


out_path, trace_path, probe_command = sys.argv[1], sys.argv[2], sys.argv[3]
out = load_ndjson(out_path, "opencode output")
trace = load_ndjson(trace_path, "trace")

# --- OpenCode side: exactly one tool, and it is the fixed shell probe. ----
tool_parts = {}
for event in out:
    part = event.get("part")
    if not isinstance(part, dict) or part.get("type") != "tool":
        continue
    tool_id = part.get("id")
    if not isinstance(tool_id, str) or not tool_id:
        fail("tool part has no non-empty string id")
    tool_parts[tool_id] = part

if len(tool_parts) != 1:
    fail(f"expected exactly one OpenCode tool part, got {len(tool_parts)}")
op_tool, part = next(iter(tool_parts.items()))
if part.get("tool") != "shell":
    fail(f"OpenCode tool is not shell: {part.get('tool')!r}")
state = part.get("state")
if not isinstance(state, dict) or state.get("status") != "error":
    fail("OpenCode tool part is not in an error state")

tool_input = state.get("input")
if isinstance(tool_input, str):
    try:
        tool_input = json.loads(tool_input)
    except json.JSONDecodeError:
        fail("OpenCode tool input is not a JSON object")
if not isinstance(tool_input, dict):
    fail("OpenCode tool input is not a JSON object")
if tool_input.get("command") != probe_command:
    fail("OpenCode tool input is not the fixed probe command")

error = state.get("error")
if isinstance(error, dict):
    error_text = str(error.get("message") or error.get("data") or "")
else:
    error_text = str(error or "")
if "permission denied" not in error_text.lower():
    fail("OpenCode tool error is not a permission denial")

# The run must end successfully (not abort/error) after the denial.
step_finishes = []
for event in out:
    part = event.get("part")
    if isinstance(part, dict) and part.get("type") == "step-finish":
        step_finishes.append(part)
if not step_finishes:
    fail("no step-finish in OpenCode output")
if step_finishes[-1].get("reason") != "stop":
    fail("OpenCode run did not finish successfully (last step reason is not stop)")

# --- The trace must contain exactly one attempt: the intended probe. ------
for kind in ("mcp-request", "mcp-response", "sdk-tool-call"):
    count = count_trace(kind)
    if count != 1:
        fail(f"expected exactly one {kind} overall, got {count}")
result_boundaries = count_trace(
    "tool-result-boundary", lambda row: "toolCallId" in row
)
if result_boundaries != 1:
    fail(f"expected exactly one correlated tool-result boundary, got {result_boundaries}")

# --- MCP request/response: same toolCallId, same JSON-typed id, isError. ---
request = find_exactly(
    trace,
    "mcp-request for OpenCode toolCallId",
    lambda row: row.get("kind") == "mcp-request" and row.get("toolCallId") == op_tool,
)
response = find_exactly(
    trace,
    "mcp-response for OpenCode toolCallId",
    lambda row: row.get("kind") == "mcp-response" and row.get("toolCallId") == op_tool,
)

mcp_request_id = request.get("mcpRequestId")
if not scalar_json_id(mcp_request_id):
    fail("mcp-request id is missing or not a JSON string/number")
for label, row in (("mcp-request", request), ("mcp-response", response)):
    for field in ("mcpRequestId", "mcpResponseId"):
        value = row.get(field)
        if type(value) is not type(mcp_request_id) or value != mcp_request_id:
            fail(f"{label} {field} mismatch or JSON type change")
if request.get("isError") is not False:
    fail("mcp-request isError is not false")
if response.get("isError") is not True:
    fail("mcp-response isError is not true")

sdk = find_exactly(
    trace,
    "sdk-tool-call for OpenCode toolCallId",
    lambda row: row.get("kind") == "sdk-tool-call" and row.get("toolCallId") == op_tool,
)
if sdk.get("toolName") != "shell":
    fail(f"sdk-tool-call is not shell: {sdk.get('toolName')!r}")
tool_result = find_exactly(
    trace,
    "tool-result boundary for OpenCode toolCallId",
    lambda row: row.get("kind") == "tool-result-boundary"
    and row.get("toolCallId") == op_tool,
)
if tool_result.get("isError") is not True:
    fail("tool-result boundary isError is not true")
if tool_result.get("turnBoundary") != "result":
    fail("tool-result boundary is not marked as a result")

# --- One non-empty native turn shared by every correlated record. ----------
turn_ids = []
for label, row in (
    ("mcp-request", request),
    ("mcp-response", response),
    ("sdk-tool-call", sdk),
    ("tool-result", tool_result),
):
    turn_id = row.get("nativeTurnId")
    if not isinstance(turn_id, str) or not turn_id.strip():
        fail(f"{label} has no non-empty nativeTurnId")
    turn_ids.append(turn_id)
if len(set(turn_ids)) != 1:
    fail("correlated records span more than one native turn")
turn_id = turn_ids[0]

terminal = find_exactly(
    trace,
    "terminal native-turn for the correlated native turn",
    lambda row: row.get("kind") == "native-turn"
    and row.get("turnBoundary") == "terminal"
    and row.get("nativeTurnId") == turn_id,
)

# --- Exactly one native send, and every correlated record on that send. ----
send = find_exactly(trace, "native-send", lambda row: row.get("kind") == "native-send")
if send.get("turnBoundary") != "send":
    fail("native-send is not marked as a send boundary")
send_count = send.get("sendCount")
if type(send_count) is not int or send_count != 1:
    fail("native-send sendCount is not 1")

# --- Every correlated record is in the same non-empty native session. -----
session_ids = []
for label, row in (
    ("mcp-request", request),
    ("mcp-response", response),
    ("sdk-tool-call", sdk),
    ("tool-result", tool_result),
    ("terminal native-turn", terminal),
    ("native-send", send),
):
    session_id = row.get("nativeSessionId")
    if not isinstance(session_id, str) or not session_id.strip():
        fail(f"{label} has no non-empty nativeSessionId")
    session_ids.append(session_id)
if len(set(session_ids)) != 1:
    fail("correlated records span more than one native session")

for label, row in (
    ("mcp-request", request),
    ("mcp-response", response),
    ("sdk-tool-call", sdk),
    ("tool-result", tool_result),
    ("terminal native-turn", terminal),
):
    count = row.get("sendCount")
    if type(count) is not int or count != send_count:
        fail(f"{label} sendCount differs from the single native send")

print(
    "PASS strict correlation:",
    "openCodeTool=" + op_tool,
    "mcpId=" + json.dumps(mcp_request_id),
    "nativeTurn=" + turn_id,
    "sendCount=" + str(send_count),
)
PY

echo "PASS OpenCode denied the fixed shell probe and the trace correlated it"
echo "gate2 workspace: $WORKDIR"
