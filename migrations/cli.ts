#!/usr/bin/env bun
import type { MigrationPhase, MigrationRisk } from "./define-migration";
import { dynamoDBClient, docClient } from "@lib/db/client";
import { createRunnerEnvironment } from "./resolve-runner-environment";
import {
  resolveArtifactsDir,
  runLedgerRecovery,
  runMigrations,
} from "./runner";
import { dynamoTableExists, resolveLedgerTableName } from "./table-readiness";
import type { LedgerRecoveryMode } from "./ledger";

const USAGE = `Usage:
  bun migrations/cli.ts --phase <pre-deploy|post-deploy> --mode <dry-run|apply> [--risk <low|high>] [--id <id>] [--environment <dev|prod>]
  bun migrations/cli.ts --mode <unlock|reset-lock|mark-done> --id <id> --confirm [--environment <dev|prod>]

Deploy workflows:
  bun migrations/cli.ts --phase pre-deploy --mode apply --risk low
  bun migrations/cli.ts --phase post-deploy --mode apply --risk low

Manual high-risk:
  bun migrations/cli.ts --phase post-deploy --mode dry-run --risk high --id <YYYY-MM-DD-slug>
  bun migrations/cli.ts --phase post-deploy --mode apply --risk high --id <YYYY-MM-DD-slug>

Stuck-lock recovery (requires --id and --confirm; row must currently be running):
  bun migrations/cli.ts --mode unlock --id <YYYY-MM-DD-slug> --confirm
  bun migrations/cli.ts --mode mark-done --id <YYYY-MM-DD-slug> --confirm`;

type CliMode = "dry-run" | "apply" | LedgerRecoveryMode;

function readFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) {
    return undefined;
  }
  return argv[index + 1];
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function isRecoveryMode(mode: CliMode): mode is LedgerRecoveryMode {
  return mode === "unlock" || mode === "reset-lock" || mode === "mark-done";
}

function parsePhase(value: string | undefined): MigrationPhase {
  if (value === "pre-deploy" || value === "post-deploy") {
    return value;
  }
  throw new Error(USAGE);
}

function parseMode(value: string | undefined): CliMode {
  if (
    value === "dry-run" ||
    value === "apply" ||
    value === "unlock" ||
    value === "reset-lock" ||
    value === "mark-done"
  ) {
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

  let mode: CliMode;
  try {
    mode = parseMode(readFlag(argv, "mode"));
  } catch (error) {
    const message = error instanceof Error ? error.message : USAGE;
    console.error(message);
    process.exit(1);
  }

  const id = readFlag(argv, "id");
  const environment = readFlag(argv, "environment");
  const env = createRunnerEnvironment(environment);
  const artifactsDir = resolveArtifactsDir();

  if (isRecoveryMode(mode)) {
    if (!id) {
      console.error("Lock recovery requires --id <migration-id>");
      process.exit(1);
    }
    if (!hasFlag(argv, "confirm")) {
      console.error(
        "Lock recovery requires --confirm (refuses to reset or mark-done without explicit confirmation)",
      );
      process.exit(1);
    }
    const tableName = resolveLedgerTableName(env);
    if (!(await dynamoTableExists(dynamoDBClient, tableName))) {
      console.error(
        `SamsDataTable ${tableName} does not exist (migration ledger storage)`,
      );
      process.exit(1);
    }
    const result = await runLedgerRecovery({
      migrationId: id,
      mode,
      env,
      docClient,
      dynamoClient: dynamoDBClient,
      artifactsDir,
    });
    process.exit(result.exitCode);
  }

  let phase: MigrationPhase;
  let risk: MigrationRisk | undefined;
  try {
    phase = parsePhase(readFlag(argv, "phase"));
    risk = parseRisk(readFlag(argv, "risk"));
  } catch (error) {
    const message = error instanceof Error ? error.message : USAGE;
    console.error(message);
    process.exit(1);
  }

  if (risk === "high" && mode === "apply" && !id) {
    console.error(
      "High-risk apply requires --id <migration-id> (use workflow_dispatch)",
    );
    process.exit(1);
  }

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
