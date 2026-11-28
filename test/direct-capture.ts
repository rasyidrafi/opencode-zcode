/**
 * Direct boundary capture (offline protocol prototype).
 *
 * `ZCodeHost.createSession` builds the exact `session/create` JSON-RPC
 * body via production `exactMcpToolPolicy`, and an in-process fake
 * transport captures THAT body verbatim beside a REAL `JsonRpcClient`.
 * Wire name derivation and filtering by the pinned runtime's `D7e`
 * predicate are reproduced in JS (see `d7eNames` below, mirroring the
 * bundle): a tool is offered iff its wire name is in the allowlist.
 *
 * The capture asserts the EXACT `mcpServers` + `toolAllowlist` bodies the
 * production helper emits for empty and populated inputs. It does NOT
 * observe the pinned runtime's outbound model request and must not be
 * described as measuring it.
 */

import { JsonRpcClient } from "../src/protocol.js";
import { exactMcpToolPolicy, runtimeNode } from "../src/host.js";
import { wireToolName } from "../src/bridge.js";
import type { ToolDefinition } from "../src/events.js";

export interface CapturedCreateBody {
  workspace: { workspacePath: string; workspaceKey: string };
  mcpServers: Array<Record<string, unknown>>;
  toolAllowlist: string[];
}

export async function captureCreateBody(tools: readonly ToolDefinition[]): Promise<CapturedCreateBody> {
  const written: string[] = [];
  let handler: ((line: string) => void) | null = null;
  const transport = {
    writeLine(line: string) {
      written.push(line);
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number" && handler) {
        queueMicrotask(() => handler?.(JSON.stringify({ id: msg.id, result: { session: { sessionId: "sess-capture" } } })));
      }
    },
    onLine(h: (line: string) => void) {
      handler = h;
    },
    onClose() {},
  };
  const client = new JsonRpcClient(transport, {}, 5_000);
  const mcpServer = {
    name: "opencode",
    command: runtimeNode(),
    args: ["/capture/bridge-mcp.cjs"],
    env: [{ name: "PATH", value: process.env.PATH ?? "" }],
    alwaysLoad: true,
  };
  const policy = exactMcpToolPolicy(mcpServer, tools);
  await client.request("session/create", {
    workspace: { workspacePath: "/tmp/capture", workspaceKey: "capture" },
    model: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } },
    ...policy,
    dynamicWorkflowEnabled: false,
    titleGenerationEnabled: false,
  });
  const msg = JSON.parse(written[0]) as { params: CapturedCreateBody };
  return msg.params;
}

/**
 * Mirror of the pinned runtime's `D7e` filter (bundle): yields a tool iff
 * its wire name is in `allowedTools` (and not disallowed). Reproduced in JS
 * so the offline test can verify the composed definition set without the
 * binary. NOT a substitute for observing the runtime itself.
 */
export function d7eNames(tools: readonly ToolDefinition[], allowedTools: readonly string[]): string[] {
  const allowed = new Set(allowedTools);
  return tools.map((t) => wireToolName(t.name)).filter((name) => allowed.has(name));
}
