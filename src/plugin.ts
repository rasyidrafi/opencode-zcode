import { Model, Plugin, Provider } from "@opencode/plugin";
import { HEADERS, ZCodeLanguageModel } from "./language-model.js";
import { ZCodeSessionRegistry, type SessionStore } from "./session-registry.js";
import { openSafeTraceFileSink, type SafeTraceFileSink } from "./trace-file.js";
import { setGlobalRegistry } from "./shared.js";

export const PLUGIN_ID = "opencode-zcode";
export const PROVIDER_ID = "zcode";
export const PROVIDER_NAME = "ZCode";
export const PROVIDER_PACKAGE = "aisdk:zcode";
/** Models.dev's canonical provider for the ZCode models; also the GUI icon. */
const PROVIDER_CANONICAL = "zai";
const MODEL_FAMILY = "zcode";

/**
 * OpenChamber treats a provider as having credentials when `settings.apiKey`
 * is non-empty, which is what keeps its Providers page from hiding the model
 * list. ZCode authenticates in its own desktop credential store, so the key
 * is a placeholder; the plugin supplies the AI SDK and never sends it to
 * ZCode.
 */
const PROVIDER_API_KEY = "zcode";

const AGENT_OPTION = "zcodeAgent";
const INSTRUCTIONS_OPTION = "zcodeInstructions";

/** Presentation names for the catalog rows, whose `displayLabel` is the id. */
const MODEL_NAMES: Readonly<Record<string, string>> = {
  "GLM-5.3-Flash": "GLM 5.3 Flash",
};

const EXCLUDED_INSTRUCTIONS = new Set(["core/date", "core/environment", "core/codemode"]);

interface SystemPart {
  readonly text: string;
  readonly metadata?: unknown;
}

/**
 * OpenCode's own instruction files, excluding what ZCode supplies itself (the
 * date and environment). The first system part is OpenCode's stock prompt,
 * which ZCode does not need; only the instruction sources OpenCode loaded are
 * forwarded.
 */
function instructionsText(system: ReadonlyArray<SystemPart>): string {
  const texts: string[] = [];
  for (const part of system.slice(1)) {
    const metadata = part.metadata as
      | { experimental?: { instructions?: ReadonlyArray<{ key: string; text: string }> } }
      | undefined;
    const instructions = metadata?.experimental?.instructions;
    if (instructions === undefined) {
      if (part.text.length > 0) texts.push(part.text);
      continue;
    }
    for (const source of instructions) {
      if (EXCLUDED_INSTRUCTIONS.has(source.key)) continue;
      texts.push(source.text);
    }
  }
  return texts.join("\n\n");
}

export function toModelInfo(providerID: ReturnType<typeof Provider.ID.make>, model: Record<string, unknown>) {
  const modelId = String(model.modelId ?? "");
  const base = Model.Info.default(providerID, Model.ID.make(modelId));
  const contextLimit = typeof model.contextLimit === "number" ? model.contextLimit : 1_048_576;
  const outputLimit = typeof model.outputLimit === "number" ? model.outputLimit : 8_192;
  const displayLabel = typeof model.displayLabel === "string" ? model.displayLabel : modelId;
  const released = typeof model.releaseDate === "string" ? Date.parse(model.releaseDate) : Number.NaN;
  return {
    ...base,
    modelID: Model.ID.make(modelId),
    name: MODEL_NAMES[modelId] ?? displayLabel,
    family: Model.Family.make(MODEL_FAMILY),
    // Text only: session/send carries plain text. Advertising image input
    // would promise a capability the turn path does not implement.
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [{ id: Model.VariantID.make("high") }],
    time: { released: Number.isFinite(released) && released > 0 ? released : 0 },
    limit: { context: contextLimit, output: outputLimit },
  };
}

function catalogModels(): Array<Record<string, unknown>> {
  // Only GLM-5.3-Flash is verified against the live app-server. GLM-5.3 is
  // not advertised until it is verified likewise.
  return [
    { modelId: "GLM-5.3-Flash", displayLabel: "GLM-5.3-Flash", contextLimit: 1_048_576, outputLimit: 8_192 },
  ];
}

/**
 * OpenCode plugin entrypoint.
 *
 * Registers the `zcode` provider and supplies its AI SDK. OpenCode owns the
 * agent loop; ZCode is the language model, and OpenCode's tools reach ZCode
 * through the per-session MCP bridge.
 */
export const ZCodePlugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const store: SessionStore = {
      get: async (key) => {
        const value = await ctx.storage.get(key);
        return typeof value === "string" ? value : undefined;
      },
      set: async (key, value) => {
        await ctx.storage.set(key, value);
      },
    };
    const registry = new ZCodeSessionRegistry(
      {
        zcodeBin: process.env.ZCODE_BIN ?? "/opt/ZCode/resources/glm/zcode.cjs",
        appVersion: process.env.ZCODE_APP_VERSION ?? "4.0.0",
      },
      store,
    );
    setGlobalRegistry(registry);

    let traceSink: SafeTraceFileSink | null = null;
    if (process.env.ZCODE_SAFE_TRACE_FILE) {
      try {
        const sink = await openSafeTraceFileSink(process.env.ZCODE_SAFE_TRACE_FILE);
        traceSink = sink;
        registry.nativeTraceSink = (record) => sink.record(record);
      } catch {
        // Tracing is diagnostic and off by default: keep the provider usable
        // when the trace path is unsafe (symlink, non-file, permissions).
        try {
          console.warn("[opencode-zcode] failed to open safe trace file");
        } catch {
          // Ignore a broken console.
        }
      }
    }

    const providerID = Provider.ID.make(PROVIDER_ID);
    const modelInfos = catalogModels().map((model) => toModelInfo(providerID, model));

    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: PROVIDER_NAME,
          activation: "enabled",
          package: PROVIDER_PACKAGE,
          canonical: Provider.ID.make(PROVIDER_CANONICAL),
          settings: { apiKey: PROVIDER_API_KEY },
        },
        models: modelInfos,
      });
    });

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = {
          languageModel: (modelID: string) =>
            new ZCodeLanguageModel(modelID, event.options, registry, event.model.canonical ?? event.model.providerID),
        };
      },
      { providerID },
    );

    await ctx.session.hook(
      "model.request",
      async (event) => {
        if (event.model.providerID !== PROVIDER_ID) return;
        event.headers[HEADERS.kind] = event.kind;
        if (event.kind === "primary") event.headers[HEADERS.session] = event.sessionID;
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID });
          event.headers[HEADERS.directory] = session.location.directory;
          const fork = (session as { fork?: { sessionID?: string } }).fork;
          if (event.kind === "primary" && fork?.sessionID) event.headers[HEADERS.forkSource] = fork.sessionID;
        } catch {
          // Keep the default directory.
        }
      },
      { providerID },
    );

    await ctx.session.hook(
      "retry",
      async (event) => {
        event.decision = { retry: false };
      },
      { providerID },
    );

    for (const kind of ["context", "compaction", "generate"] as const) {
      await ctx.session.hook(
        kind,
        async (event) => {
          const agent = await ctx.agent.get({ agentID: event.agent });
          event.options[AGENT_OPTION] = agent.data.system ?? "";
          event.options[INSTRUCTIONS_OPTION] = instructionsText(event.system as ReadonlyArray<SystemPart>);
        },
        { providerID },
      );
    }

    return async () => {
      try {
        await registry.closeAll();
      } finally {
        if (traceSink !== null) {
          registry.nativeTraceSink = null;
          try {
            // Awaits every queued write, syncs, and closes the handle.
            await traceSink.close();
          } catch {
            try {
              console.warn("[opencode-zcode] safe trace flush failed");
            } catch {
              // Ignore a broken console.
            }
          }
        }
      }
    };
  },
});

export default ZCodePlugin;
