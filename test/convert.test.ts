/** Convert + prompt passthrough tests (kept separate for the unit subset). */
import { describe, expect, test } from "bun:test";
import { StreamConverter } from "../src/convert.js";

const LIVE = describe;

LIVE("convert", () => {
  test("unknown harness events produce no stream parts", () => {
    const converter = new StreamConverter();
    expect(converter.convert({ type: "tool.started", callId: "c", name: "read" })).toEqual([]);
    expect(converter.convert({ type: "session.closed" })).toEqual([]);
  });
});
