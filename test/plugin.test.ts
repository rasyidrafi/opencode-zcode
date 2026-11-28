/** Plugin model-info mapping. */
import { describe, expect, test } from "bun:test";
import { Provider, Model } from "@opencode/plugin";
import { toModelInfo } from "../src/plugin.js";

const LIVE = describe;

LIVE("toModelInfo", () => {
  test("maps catalog rows to OpenCode model info", () => {
    const providerID = Provider.ID.make("zcode");
    const info = toModelInfo(providerID, { modelId: "GLM-5.3-Flash", displayLabel: "GLM-5.3-Flash" });
    expect(info.modelID).toBe(Model.ID.make("GLM-5.3-Flash"));
    expect(info.name).toBe("GLM 5.3 Flash");
    expect(info.capabilities.tools).toBe(true);
    expect(info.limit.context).toBe(1_048_576);
    expect(info.variants).toHaveLength(1);
    expect(info.variants[0].id).toBe(Model.VariantID.make("high"));
  });
});
