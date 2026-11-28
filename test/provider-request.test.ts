/**
 * Provider-facing exact definition capture (offline, in-process).
 *
 * Captures the production `session/create` body verbatim (mcpServers +
 * toolAllowlist) and composes it with a JS mirror of the pinned runtime's
 * `D7e` filter to derive the effective definition names, for empty and
 * populated inputs. Assertions are on the definition NAMES.
 *
 * BLOCKED (stated, not claimed): the pinned runtime's actual outbound
 * model request body / effective payload was NOT observed. The app-server
 * talks to the hosted endpoint, and its internal `D7e` application cannot
 * be intercepted without credentials + a synthetic provider. This test
 * proves the harness-side policy composition only; the live wire-name +
 * count + competitor evidence (live-* tests) complements but does not
 * directly measure that payload either.
 */

import { describe, expect, test } from "bun:test";
import { captureCreateBody, d7eNames } from "./direct-capture.js";
import type { ToolDefinition } from "../src/events.js";

const tools: ToolDefinition[] = [
  { name: "shell", description: "Run.", inputSchema: { type: "object" } },
  { name: "read", description: "Read.", inputSchema: { type: "object" } },
];

describe("captured create body + D7e composition", () => {
  test("empty: captured body has zero allowlist; D7e set is empty", async () => {
    const body = await captureCreateBody([]);
    expect(body.mcpServers.map((s) => s.name)).toEqual(["opencode"]);
    expect(body.toolAllowlist).toEqual([]);
    expect(d7eNames(tools, body.toolAllowlist)).toEqual([]);
  });

  test("populated: captured body is the exact wire set; D7e filters to it", async () => {
    const body = await captureCreateBody(tools);
    expect(body.mcpServers.map((s) => s.name)).toEqual(["opencode"]);
    expect(body.toolAllowlist).toEqual(["mcp__opencode__shell", "mcp__opencode__read"]);
    // Filtering the full catalog through the captured allowlist yields
    // exactly the captured set — competitor/builtin names excluded.
    expect(d7eNames([...tools, { name: "Bash", inputSchema: { type: "object" } } as ToolDefinition], body.toolAllowlist)).toEqual([
      "mcp__opencode__shell",
      "mcp__opencode__read",
    ]);
    expect(body.toolAllowlist).not.toContain("Bash");
    expect(body.toolAllowlist.some((n) => n.startsWith("mcp__unrelated__"))).toBe(false);
  });
});
