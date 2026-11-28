# opencode-zcode

Run [ZCode](https://z.ai) (official app-server) inside
[OpenCode](https://opencode.ai) through the same adapter shape as
opencode-muse.

## How it works

```text
OpenCode (owns the agent loop)
  └─ plugin opencode-zcode
       └─ LanguageModelV3 (ZCode is the model)
            └─ app-server (`zcode.cjs app-server --stdio`, runtime 4.0.0)
                 └─ per-session MCP bridge (exact tool allowlist)
                      └─ OpenCode executes the tool
```

The plugin registers a `zcode` provider and supplies its AI SDK, so OpenCode
treats ZCode as a **language model**. OpenCode owns the loop, the
conversation, and every tool call:

- ZCode runs its turn against the official app-server and calls OpenCode's
  tools through a per-session MCP bridge.
- Each tool call is emitted as an AI SDK `tool-call` part; OpenCode routes it
  through its normal tool executor and permission checks, then feeds the
  result back on the next step.
- Compaction, titles, and agent prompts work because OpenCode owns the loop.
  Resume only restores a stored native-session mapping and is not claimed as
  full context restoration. Native steering, native approvals, queued
  input, and image attachments are not supported (fail closed).

The app-server starts with native auxiliary features disabled
(`nativeSearchEnhancementsEnabled: false`, `memoryEnabled: false`,
`toolSearchMode: "off"`, `agentAlwaysBackgroundEnabled: false`) so ZCode never
executes tools itself: only the exact MCP allowlist reaches the model, and
every one of those calls parks until OpenCode answers.

## Requirements

| | |
| --- | --- |
| OpenCode | v2.2+ |
| ZCode app-server | bundled `zcode.cjs` from a ZCode install (`/opt/ZCode/resources/glm/zcode.cjs` on Linux) |
| Encrypted local token | `~/.zcode/v2/credentials.json` + `~/.config/opencode-zcode/credential-secret` |
| Start Plan account | enabled via the provider overlay (`provider/updateAccountConfig`) |
| Node / Bun | Node >= 22 (the app-server requires Node; under Bun the host spawns `node`), or Bun >= 1.4 |

## Install

```jsonc title="opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "/absolute/path/to/opencode-zcode" }],
}
```

Then run:

```sh
opencode run --model zcode/GLM-5.3-Flash "Summarize this repository"
```

For a local checkout installed by absolute path, run `bun install && bun run
build` first so `dist/index.js` exists.

## Configuration

Environment variables read by the plugin:

| Variable | Default | Description |
| --- | --- | --- |
| `ZCODE_BIN` | `/opt/ZCode/resources/glm/zcode.cjs` | ZCode app-server bundle. |
| `ZCODE_APP_VERSION` | `4.0.0` | Runtime version reported to the app-server (probed value). |

## Permissions, approval, and questions

The plugin does not build its own approval or question flow. Every tool ZCode
calls is an **OpenCode tool**, executed by OpenCode's own executor, so
OpenCode's permission system applies unchanged.

- Each OpenCode tool calls `permission.assert(...)` inside its own `execute`.
  The bridge forwards the call, so the check runs with the session's rules and
  prompts the user when a rule says `ask`.
- Questions are the OpenCode `question` tool. It is permission-gated and
  renders an OpenCode form. If the agent allows it, it is exposed to ZCode
  like any other tool.

Which tools reach ZCode is exactly the agent's permission set.

Tool names offered to ZCode are validated for collisions (case-insensitive,
MCP-prefix-aware) and rejected when they would be ambiguous. The allowlist
sent to ZCode is exact — wildcards are not supported and fail closed.

## Development

```sh
bun install
bun run check      # tsc --noEmit && bun test
bun test           # unit + fake-protocol tests (live files skip)
ZCODE_LIVE=1 bun test test/live.test.ts test/tool-live.test.ts  # live app-server
bun run build      # emit dist/ (including the bridge subprocess script)
bun run test:pack  # pack + Node/TypeScript smoke of the published package
```

`bun run build` is required before installing a checkout by absolute path:
the package entry points at `dist/index.js`, because Node cannot strip
TypeScript sources inside `node_modules`. A published tarball already contains
`dist`, and `npm pack` rebuilds it via `prepack`.

## Layout

```text
src/
  capabilities.ts     observed ZCode capabilities
  events.ts           normalized harness events
  protocol.ts         JSON-RPC transport, callbacks, allowlist building
  auth.ts             encrypted-token decrypt, env sanitization, revision
  host.ts             spawn/supervise app-server, overlay, session create
  bridge.ts           per-session MCP bridge (loopback HTTP + stdio script)
  bridge-mcp.cjs      stdio MCP subprocess spawned by ZCode
  session.ts          native session wrapper + subscription
  adapter.ts          per-session harness bridge (parked calls)
  session-registry.ts live sessions and parked tool calls
  prompt.ts           LanguageModelV3 prompt extraction
  convert.ts          harness events -> AI SDK stream parts
  language-model.ts   ZCode as a LanguageModelV3
  shared.ts           registry singleton shared with the plugin
  plugin.ts           OpenCode plugin: provider, AI SDK, hooks
test/
  protocol.test.ts    fake JSON-RPC peer, allowlist, event translation
  bridge.test.ts      live bridge HTTP round trip
  session.test.ts     converter, prompt, usage, parking
  registry.test.ts    lifecycle over a fake host
  convert.test.ts     converter edge cases
  plugin.test.ts      model-info mapping
  live.test.ts        live app-server: streamed turn + bridge creation
  tool-live.test.ts   live tool round trip through the parked bridge
```

## Status

Unit, fake-protocol, and live app-server tests pass (see above for the live
commands), including composed `doStream -> tool-call -> tool-result ->
continuation`, lifecycle, startup, timer-ownership, and transport-death
regressions. Live verification includes a streamed text turn, an
MCP-bridge session creation with readiness probing, and a full parked
tool round trip at the harness level. A full `opencode run` text turn
against the plugin was also verified, including the permission path:
configs that allow a file-reading tool complete the tool call and return
the file contents.

The denial evidence remains incomplete. An OpenCode shell denial was observed
in a run where ZCode asked for the shell tool, but the available logs did not
correlate the denial with the original parked MCP request or show the result
returned to that request. The interrupted-bridge regression is deterministic,
but is not a live OpenCode denial proof. The live catalog test observes the
bridge's `tools/list` request and native model-request tool count, but does not
independently establish all names in the model provider's effective payload or
test a connected unrelated MCP server.

Any capability not observed live (for example `supportsSteering`
or native approvals) is reported as unsupported.

The app-server protocol is probed from the bundled bundle (`app-server
--stdio`, runtime version 4.0.0); no revision or probe path is hardcoded.
The overlay revision marker follows the probed format
`zcode-builtin:<n>:<sha256(path)>`.
