import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function pinnedBunVersion(): string {
  return readFileSync(join(root, ".bun-version"), "utf8").trim();
}

describe("Bun version sync", () => {
  it("matches package.json packageManager", () => {
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { packageManager?: string };
    expect(pkg.packageManager).toBe(`bun@${pinnedBunVersion()}`);
  });

  it("setup-bun steps use bun-version-file and no hardcoded bun-version", () => {
    const workflowsDir = join(root, ".github", "workflows");
    const workflowFiles = readdirSync(workflowsDir).filter((name) =>
      name.endsWith(".yml"),
    );

    let setupBunSteps = 0;

    for (const name of workflowFiles) {
      const content = readFileSync(join(workflowsDir, name), "utf8");
      const uses = content.match(/oven-sh\/setup-bun@[^\s]+/g) ?? [];
      if (uses.length === 0) {
        continue;
      }

      setupBunSteps += uses.length;

      const hardcoded = content.match(/^\s*bun-version:\s*/gm) ?? [];
      expect(hardcoded, `${name} must not hardcode bun-version`).toEqual([]);

      const filePins =
        content.match(/^\s*bun-version-file:\s*\.bun-version\s*$/gm) ?? [];
      expect(filePins.length, `${name} bun-version-file count`).toBe(
        uses.length,
      );
    }

    expect(setupBunSteps).toBeGreaterThan(0);
  });

  it("environment.json Bun pin matches .bun-version when present", () => {
    const envPath = join(root, ".cursor", "environment.json");
    if (!existsSync(envPath)) {
      return;
    }

    const env = JSON.parse(readFileSync(envPath, "utf8")) as {
      install?: string;
    };
    const install = env.install ?? "";
    const pinned = pinnedBunVersion();

    const hardcoded = install.match(/bun-v(\d+\.\d+\.\d+)/);
    if (hardcoded) {
      expect(hardcoded[1]).toBe(pinned);
      return;
    }

    expect(install.includes(".bun-version")).toBe(true);
  });
});
