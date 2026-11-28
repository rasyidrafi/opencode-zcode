/**
 * Published package contract.
 *
 * The runtime entry points must resolve to emitted JavaScript in `dist`, not
 * to TypeScript sources: Node refuses to strip types inside `node_modules`,
 * so a `src/*.ts` entry makes the packed package unimportable. Development
 * imports in this repository stay relative (`../src/...`), so tests do not
 * depend on the package entry.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  main?: string;
  module?: string;
  types?: string;
  files?: string[];
  exports?: Record<string, unknown>;
};

const runtimeEntry = "./dist/index.js";
const typeEntry = "./dist/index.d.ts";

describe("published package entry points", () => {
  test("main, module, types, and exports point at built files", () => {
    expect(pkg.main).toBe(runtimeEntry);
    expect(pkg.module).toBe(runtimeEntry);
    expect(pkg.types).toBe(typeEntry);
    expect(pkg.exports?.["."]).toEqual({
      types: typeEntry,
      import: runtimeEntry,
      default: runtimeEntry,
    });
    expect(pkg.exports?.["./package.json"]).toBe("./package.json");
  });

  test("no runtime entry resolves to a TypeScript source file", () => {
    const entry = pkg.exports?.["."] as Record<string, string> | undefined;
    expect(entry).toBeDefined();
    for (const target of [pkg.main, pkg.module, entry?.import, entry?.default]) {
      expect(target).not.toMatch(/\.tsx?$/);
      expect(target).not.toMatch(/(^|\/)src\//);
    }
  });

  test("the build output directories ship in the tarball", () => {
    expect(pkg.files).toContain("dist");
    expect(pkg.files).toContain("src");
  });
});
