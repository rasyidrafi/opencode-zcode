# Research notes

Protocol surface probed from the bundled app-server (`zcode.cjs app-server --stdio`,
runtime 4.0.0, method names from the bundled schema dump):

- `provider/updateAccountConfig` (Pfn): install the Start Plan overlay.
  Revision marker `zcode-builtin:<n>:<sha256(path)>` — the probed hash covers
  the *path string*, not the file content.
- `session/create` (Ylt): exact `toolAllowlist` of MCP tool names
  (`mcp__<server>__<tool>`), `mcpServers` stdio entries, model selection with
  `options.reasoningLevel` (required for GLM models; probed value `high`).
- `session/subscribe` (ofn): `{sessionId, deliveryKind:"desktop-continuous", includeSnapshot}`.
- `session/send` (gfn): `{sessionId, content, modelSelection}`.
- `session/stop` (bfn) / `session/close` (Tfn): `{sessionId}`.
- `session/usage` (lfn): token counts.
- `mcp/list` (Flt): per-server `{status, toolCount, updatedAt, protocolEra}`.
- `session/requestRuntimePreferences`: answer with every native auxiliary
  feature disabled.
- `interaction/requestProviderRuntimeHeaders`: answer
  `{headersApplied:true, requestAuth:{apiKey}}` — the decrypted token is only
  sent to the app-server callback, never logged.
- `session/event` notifications: `{eventId, sequenceNumber, sessionId,
  timestamp, type, payload, seq, deliveryKind, ...}`. Text/reasoning arrive as
  `model.streaming` with `kind=text_delta|reasoning_delta`; tool calls as
  `model.streaming kind=tool_call` and `tool.updated kind=scheduled|started|error`;
  terminals as `turn.completed|turn.failed`.

The MCP readiness probe therefore cannot rely on `mcp/list` toolCount alone:
it is a cached pool snapshot that can freeze at 0. Readiness requires both
`mcp/list` reporting `connected` and the bridge answering `tools/list` over
its own loopback HTTP endpoint.

Credentials: AES-256-GCM with the SHA-256 of the raw credential-secret *bytes*
(trimming changes the key and fails authentication).
