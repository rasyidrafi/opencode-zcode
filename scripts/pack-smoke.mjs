#!/usr/bin/env node
/**
 * Packed-package smoke test.
 *
 * Packs the repository with `npm pack`, extracts it into an isolated consumer,
 * and verifies with Node (not Bun):
 *   1. `import "@rasyid_rafi/opencode-zcode"` resolves the package export;
 *   2. the exported plugin and named exports are present;
 *   3. TypeScript resolves the package `types` entry from a consumer;
 *   4. the built `dist/bridge-mcp.cjs` exists next to the host module and runs
 *      under Node (fail-closed without bridge env).
 *
 * No credentials or live provider traffic are involved. Artifacts stay under
 * `/tmp/opencode` by default. `PACK_SMOKE_DIR` overrides only the *parent*
 * directory; each run gets a fresh `mkdtemp` child and the parent is never
 * removed, so an override such as `.` cannot delete the caller's files.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const parent = resolve(process.env.PACK_SMOKE_DIR ?? "/tmp/opencode/zcode-pack-smoke");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repo,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 180_000,
  });
  if (result.error) throw result.error;
  if (result.status !== (options.status ?? 0)) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${String(result.status)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return result;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

mkdirSync(parent, { recursive: true, mode: 0o700 });
const work = mkdtempSync(join(parent, "opencode-zcode-pack-"));
// Test hook: exercise parent/child selection without running the pack. The
// safety regression checks sentinels, `.` overrides, and concurrent children.
if (process.env.PACK_SMOKE_PREPARE_ONLY === "1") {
  writeSync(1, `${work}\n`);
  process.exit(0);
}
const consumer = join(work, "consumer");

const pack = run("npm", ["pack", "--json", "--pack-destination", work]);
const parsed = JSON.parse(pack.stdout);
assert(Array.isArray(parsed) && parsed.length === 1, "npm pack did not report exactly one tarball");
const packed = parsed[0];
const tarball = join(work, packed.filename);
assert(existsSync(tarball), `missing packed tarball: ${tarball}`);

const extracted = join(work, "extracted");
mkdirSync(extracted, { recursive: true });
run("tar", ["-xzf", tarball, "-C", extracted]);
const packageRoot = join(extracted, "package");
const packedManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
assert(packedManifest.main === "./dist/index.js", `packed main is not dist/index.js: ${String(packedManifest.main)}`);
assert(packedManifest.module === "./dist/index.js", `packed module is not dist/index.js: ${String(packedManifest.module)}`);
assert(packedManifest.types === "./dist/index.d.ts", `packed types is not dist/index.d.ts: ${String(packedManifest.types)}`);
assert(
  packedManifest.exports?.["."]?.import === "./dist/index.js" &&
    packedManifest.exports?.["."]?.default === "./dist/index.js",
  "packed exports do not resolve to dist/index.js",
);
assert(existsSync(join(packageRoot, "dist", "index.js")), "packed package has no dist/index.js");
assert(existsSync(join(packageRoot, "dist", "index.d.ts")), "packed package has no dist/index.d.ts");
assert(existsSync(join(packageRoot, "dist", "bridge-mcp.cjs")), "packed package has no dist/bridge-mcp.cjs");
assert(
  readFileSync(join(packageRoot, "dist", "bridge-mcp.cjs")).equals(readFileSync(join(packageRoot, "src", "bridge-mcp.cjs"))),
  "dist/bridge-mcp.cjs does not match src/bridge-mcp.cjs",
);

const packageName = "@rasyid_rafi/opencode-zcode";
const installed = join(consumer, "node_modules", "@rasyid_rafi", "opencode-zcode");
mkdirSync(dirname(installed), { recursive: true });
cpSync(packageRoot, installed, { recursive: true });
for (const dependency of ["@opencode/plugin", "@ai-sdk/provider"]) {
  const [scope] = dependency.split("/");
  const target = join(consumer, "node_modules", dependency);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(join(consumer, "node_modules", scope), { recursive: true });
  symlinkSync(join(repo, "node_modules", dependency), target, "dir");
}

const imported = run(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    "import(process.argv[1]).then((m) => { if (typeof m.default !== 'object' || typeof m.ZCodePlugin !== 'object' || typeof m.toModelInfo !== 'function') process.exit(2); console.log('imported', Object.keys(m).length, 'exports'); })",
    packageName,
  ],
  { cwd: consumer },
);

writeFileSync(
  join(consumer, "types.ts"),
  [
    'import plugin, { ZCodePlugin, toModelInfo } from "@rasyid_rafi/opencode-zcode";',
    "const same: typeof plugin = ZCodePlugin;",
    "void same;",
    "void toModelInfo;",
    "",
  ].join("\n"),
);
run(join(repo, "node_modules", ".bin", "tsc"), [
  "--noEmit",
  "--strict",
  "--skipLibCheck",
  "--target",
  "ES2022",
  "--module",
  "NodeNext",
  "--moduleResolution",
  "NodeNext",
  "types.ts",
], { cwd: consumer });

const bridge = join(installed, "dist", "bridge-mcp.cjs");
const bridgeRun = spawnSync(process.execPath, [bridge], {
  cwd: consumer,
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  encoding: "utf8",
  timeout: 30_000,
});
assert(bridgeRun.status === 1, `bridge script should fail closed without env, exited ${String(bridgeRun.status)}`);
assert(
  (bridgeRun.stderr ?? "").includes("bridge url/token missing"),
  `bridge script did not report missing bridge env: ${bridgeRun.stderr}`,
);

console.log("Packed package smoke passed");
console.log(`tarball: ${tarball}`);
console.log(`consumer: ${consumer}`);
console.log(`node: ${process.version}`);
console.log(`exports: ${imported.stdout.trim()}`);
console.log("verified: package import, named exports, TypeScript types, dist bridge script");
