#!/usr/bin/env bun
import type { MigrationPhase, MigrationRisk } from "./define-migration";
import { createRunnerEnvironment } from "./resolve-runner-environment";
import { resolveArtifactsDir, runMigrations } from "./runner";

const USAGE = `Usage:
  bun migrations/cli.ts --phase <pre-deploy|post-deploy> --mode <dry-run|apply> [--risk <low|high>] [--id <id>] [--environment <dev|prod>]

Deploy workflows:
  bun migrations/cli.ts --phase pre-deploy --mode apply --risk low
  bun migrations/cli.ts --phase post-deploy --mode apply --risk low

Manual high-risk:
  bun migrations/cli.ts --phase post-deploy --mode dry-run --risk high --id <YYYY-MM-DD-slug>
  bun migrations/cli.ts --phase post-deploy --mode apply --risk high --id <YYYY-MM-DD-slug>`;

function readFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) {
    return undefined;
  }
  return argv[index + 1];
}

function parsePhase(value: string | undefined): MigrationPhase {
  if (value === "pre-deploy" || value === "post-deploy") {
    return value;
  }
  throw new Error(USAGE);
}

function parseMode(value: string | undefined): "dry-run" | "apply" {
  if (value === "dry-run" || value === "apply") {
    return value;
  }
  throw new Error(USAGE);
}

function parseRisk(value: string | undefined): MigrationRisk | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "low" || value === "high") {
    return value;
  }
  throw new Error(`--risk must be "low" or "high"`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }

  let phase: MigrationPhase;
  let mode: "dry-run" | "apply";
  let risk: MigrationRisk | undefined;
  try {
    phase = parsePhase(readFlag(argv, "phase"));
    mode = parseMode(readFlag(argv, "mode"));
    risk = parseRisk(readFlag(argv, "risk"));
  } catch (error) {
    const message = error instanceof Error ? error.message : USAGE;
    console.error(message);
    process.exit(1);
  }

  const id = readFlag(argv, "id");
  const environment = readFlag(argv, "environment");
  if (risk === "high" && mode === "apply" && !id) {
    console.error(
      "High-risk apply requires --id <migration-id> (use workflow_dispatch)",
    );
    process.exit(1);
  }

  const env = createRunnerEnvironment(environment);
  const artifactsDir = resolveArtifactsDir();
  const autoApplyOnlyLowRisk =
    mode === "apply" && risk === "low" && id === undefined;
  const result = await runMigrations({
    phase,
    mode,
    risk,
    id,
    autoApplyOnlyLowRisk,
    env,
    artifactsDir,
    gitSha: process.env.GITHUB_SHA,
  });
  process.exit(result.exitCode);
}

if (import.meta.main) {
  await main();
}
