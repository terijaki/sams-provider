#!/usr/bin/env bun
/**
 * Library build for package-root npm publish.
 *
 * Bun `--library` writes a nested `package.json` (plus LICENSE/README/.aot.*)
 * intended for `cd dist && bun publish`. This package publishes from the package
 * root via OIDC (`npm publish`), so those assets are stripped after the
 * dual-format build. Declaration output is a multi-file `.d.mts` graph (not a
 * single rolled types bundle); ship the whole `dist/` tree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const entry = join(root, "src", "index.ts");

if (existsSync(dist)) {
  rmSync(dist, { recursive: true, force: true });
}

function run(args: string[]): void {
  const result = spawnSync("bun", ["build", ...args], {
    cwd: root,
    stdio: "inherit",
  });
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }
}

// ESM runtime + declaration graph (`--library` implies `--dts`).
run([
  "--library",
  entry,
  "--outdir",
  dist,
  "--format=esm",
  "--packages=external",
  "--sourcemap=linked",
  "--entry-naming=[name].mjs",
]);

// CJS runtime (types already emitted from the ESM pass).
run([
  entry,
  "--outdir",
  dist,
  "--format=cjs",
  "--packages=external",
  "--sourcemap=linked",
  "--entry-naming=[name].cjs",
]);

for (const name of ["package.json", "LICENSE", "README.md"]) {
  const path = join(dist, name);
  if (existsSync(path)) {
    unlinkSync(path);
  }
}

for (const name of readdirSync(dist)) {
  if (name.includes(".aot.")) {
    unlinkSync(join(dist, name));
  }
}
