/**
 * Capabilities observed from the official ZCode app-server (probed against the
 * bundled `zcode.cjs` app-server, `app-server --stdio`, runtime version
 * 4.0.0).
 *
 * Every flag here was verified against the bundled protocol: `session/create`
 * (Ylt) accepts an exact `toolAllowlist` of MCP tool names and `mcpServers`;
 * `session/send` (gfn) accepts text; `session/stop`/`session/close` are
 * `{sessionId}`-only requests; events arrive as `session/event`
 * notifications carrying `{eventId, sequenceNumber, sessionId, timestamp,
 * type, payload, seq, deliveryKind, ...}`; server-initiated requests are
 * `session/requestRuntimePreferences` and
 * `interaction/requestProviderRuntimeHeaders`; `provider/updateAccountConfig`
 * (Pfn) installs the Start Plan account overlay; `mcp/list` (Flt) reports
 * per-server status. Do not turn a flag on without observing the behaviour.
 */

export interface CapabilityGroup {
  readonly [key: string]: boolean | string | number | undefined;
}

export interface HarnessCapabilities {
  readonly sessions: CapabilityGroup;
  readonly threads: CapabilityGroup;
  readonly turns: CapabilityGroup;
  readonly streaming: CapabilityGroup;
  readonly tools: CapabilityGroup;
  readonly approvals: CapabilityGroup;
  readonly usage: CapabilityGroup;
  readonly model: CapabilityGroup;
}

function disabled(): CapabilityGroup {
  return {};
}

export function disabledCapabilities(): HarnessCapabilities {
  return {
    sessions: disabled(),
    threads: disabled(),
    turns: disabled(),
    streaming: disabled(),
    tools: disabled(),
    approvals: disabled(),
    usage: disabled(),
    model: disabled(),
  };
}

export const ZCODE_CAPABILITIES: HarnessCapabilities = {
  ...disabledCapabilities(),
  sessions: {
    supportsModelSwitch: true,
    // Resume only restores a stored native-session id mapping. It does not
    // restore ZCode context, and mid-turn input is not supported.
    supportsResume: false,
    pendingRequestsSurviveRestart: false,
    maxConcurrentTurns: 1,
  },
  threads: {
    exposesNativeThreadId: true,
    canFork: false,
    canReadSnapshot: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsSteering: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: true,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    approvalsHaveNativeRequestIds: false,
  },
  usage: {
    reportsUsage: true,
  },
  model: {
    supportsReasoningLevels: true,
  },
};
