import type { DynamoDBClient as DynamoDBClientType } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mkdir } from "node:fs/promises";
import { docClient as defaultDocClient, dynamoDBClient } from "@lib/db/client";
import {
  DEFAULT_MIGRATION_ARTIFACTS_DIR,
  MARK_DONE_MAX_ATTEMPTS,
  MARK_DONE_RETRY_BASE_MS,
} from "./constants";
import { loadAllMigrations } from "./discover";
import type {
  DefinedMigration,
  MigrationContext,
  MigrationPhase,
  MigrationRisk,
} from "./define-migration";
import {
  acquireMigrationLock,
  markMigrationDone,
  markMigrationFailed,
  MigrationLedgerConflictError,
  recoverMigrationLock,
  type LedgerRecoveryMode,
} from "./ledger";
import type { MigrationRunnerEnvironment } from "./resolve-runner-environment";
import {
  appendGithubStepSummary,
  buildMigrationSummaryMarkdown,
  formatStatsSummary,
  writeMigrationArtifacts,
  type MigrationResultRow,
} from "./summary";
import {
  anyDomainTableExists,
  dynamoTableExists,
  evaluatePreDeployLedgerReadiness,
  isEphemeralPrBranchStack,
  resolveMigrationsTableName,
} from "./table-readiness";

export type MigrationRunnerLogger = MigrationContext["logger"];

const defaultLogger: MigrationRunnerLogger = {
  info: (message, extra) =>
    console.log(extra ? `${message} ${JSON.stringify(extra)}` : message),
  warn: (message, extra) =>
    console.warn(extra ? `${message} ${JSON.stringify(extra)}` : message),
  error: (message, extra) =>
    console.error(extra ? `${message} ${JSON.stringify(extra)}` : message),
};

export type RunSingleMigrationOptions = {
  migration: DefinedMigration;
  mode: "dry-run" | "apply";
  env: MigrationRunnerEnvironment;
  docClient: DynamoDBDocumentClient;
  dynamoClient: DynamoDBClientType;
  migrationsTableName: string;
  logger?: MigrationRunnerLogger;
  artifactsDir?: string;
  gitSha?: string;
  /** Test override for mark-done retry backoff. */
  finalizeSleep?: (ms: number) => Promise<void>;
  finalizeMaxAttempts?: number;
};

export type RunSingleMigrationResult = {
  row: MigrationResultRow;
  exitCode: number;
};

export function formatBlockedRunningMessage(migrationId: string): string {
  return [
    `Migration ${migrationId} is already running (ledger lock). Refuse to run twice.`,
    "Automated deploy stays fail-closed on a running lock (apply state is unknown).",
    "Operator recovery (does not hand-edit DynamoDB):",
    `  bun migrations/cli.ts --mode unlock --id ${migrationId} --environment <dev|prod>`,
    `  bun migrations/cli.ts --mode mark-done --id ${migrationId} --environment <dev|prod>`,
    'Or run GitHub Actions workflow "Run DynamoDB migration" with mode unlock (retry apply) or mark-done (apply already succeeded) and the same migration_id.',
    "Use unlock/reset-lock only if apply did not complete; use mark-done if apply already succeeded but ledger finalization failed.",
  ].join("\n");
}

function createMigrationContext(
  options: Omit<RunSingleMigrationOptions, "migration" | "mode">,
): MigrationContext {
  const logger = options.logger ?? defaultLogger;
  return {
    docClient: options.docClient,
    environment: options.env.environment,
    branch: options.env.branch,
    tables: {
      samsData: options.env.samsDataTableName,
      migrations: options.migrationsTableName,
    },
    logger,
    artifactsDir: options.artifactsDir,
  };
}

export async function ensureMigrationArtifactsDir(
  artifactsDir: string | undefined,
): Promise<void> {
  if (!artifactsDir) {
    return;
  }
  await mkdir(artifactsDir, { recursive: true });
}

export function resolveArtifactsDir(explicit?: string): string | undefined {
  return (
    explicit ??
    process.env.MIGRATION_ARTIFACTS_DIR ??
    DEFAULT_MIGRATION_ARTIFACTS_DIR
  );
}

export async function runSingleMigration(
  options: RunSingleMigrationOptions,
): Promise<RunSingleMigrationResult> {
  const logger = options.logger ?? defaultLogger;
  const { migration } = options;
  await ensureMigrationArtifactsDir(
    options.artifactsDir ?? process.env.MIGRATION_ARTIFACTS_DIR,
  );
  const handler =
    options.mode === "dry-run" ? migration.dryRun : migration.apply;

  if (options.mode === "dry-run") {
    const result = await handler(createMigrationContext(options));
    return {
      exitCode: 0,
      row: {
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "dry-run",
        status: "ok",
        statsSummary: formatStatsSummary(result.stats),
      },
    };
  }

  const startedAt = new Date().toISOString();
  const lock = await acquireMigrationLock(
    options.docClient,
    options.migrationsTableName,
    {
      migrationId: migration.id,
      phase: migration.phase,
      risk: migration.risk,
      gitSha: options.gitSha,
      startedAt,
    },
  );

  if (lock.outcome === "already-done") {
    logger.info(`Migration ${migration.id} already applied — skipping`);
    return {
      exitCode: 0,
      row: {
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "apply",
        status: "already-done",
        statsSummary: "—",
      },
    };
  }

  if (lock.outcome === "blocked-running") {
    const message = formatBlockedRunningMessage(migration.id);
    logger.error(message);
    return {
      exitCode: 1,
      row: {
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "apply",
        status: "blocked-running",
        statsSummary: formatBlockedRunningMessage(migration.id),
      },
    };
  }

  let applyResult;
  try {
    applyResult = await migration.apply(createMigrationContext(options));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await markMigrationFailed(
        options.docClient,
        options.migrationsTableName,
        migration.id,
        {
          failedAt: new Date().toISOString(),
          error: message,
        },
      );
    } catch (markError) {
      logger.warn(`Could not mark migration ${migration.id} as failed`, {
        markError:
          markError instanceof Error ? markError.message : String(markError),
      });
    }
    logger.error(`Migration ${migration.id} failed`, { error: message });
    return {
      exitCode: 1,
      row: {
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "apply",
        status: "failed",
        statsSummary: message,
      },
    };
  }

  const appliedAt = new Date().toISOString();
  try {
    await markMigrationDoneWithRetry(options, migration.id, {
      appliedAt,
      stats: applyResult.stats,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const operatorMessage = [
      `Migration ${migration.id} apply succeeded but ledger finalization failed.`,
      "The lock remains running so the migration cannot be silently re-applied.",
      formatBlockedRunningMessage(migration.id),
      `Finalization error: ${message}`,
    ].join("\n");
    logger.error(operatorMessage);
    return {
      exitCode: 1,
      row: {
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "apply",
        status: "finalize-failed",
        statsSummary: operatorMessage,
      },
    };
  }

  return {
    exitCode: 0,
    row: {
      migrationId: migration.id,
      phase: migration.phase,
      risk: migration.risk,
      mode: "apply",
      status: "done",
      statsSummary: formatStatsSummary(applyResult.stats),
    },
  };
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function markMigrationDoneWithRetry(
  options: RunSingleMigrationOptions,
  migrationId: string,
  done: { appliedAt: string; stats: Record<string, unknown> },
): Promise<void> {
  const maxAttempts = options.finalizeMaxAttempts ?? MARK_DONE_MAX_ATTEMPTS;
  const sleep = options.finalizeSleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await markMigrationDone(
        options.docClient,
        options.migrationsTableName,
        migrationId,
        done,
      );
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleep(attempt * MARK_DONE_RETRY_BASE_MS);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export type RecoverMigrationLockOptions = {
  migrationId: string;
  mode: LedgerRecoveryMode;
  env: MigrationRunnerEnvironment;
  docClient: DynamoDBDocumentClient;
  dynamoClient: DynamoDBClientType;
  logger?: MigrationRunnerLogger;
  artifactsDir?: string;
  recoveredBy?: string;
};

export async function runLedgerRecovery(
  options: RecoverMigrationLockOptions,
): Promise<RunMigrationsResult> {
  const logger = options.logger ?? defaultLogger;
  const artifactsDir = options.artifactsDir;
  await ensureMigrationArtifactsDir(artifactsDir);
  const migrationsTableName = resolveMigrationsTableName(options.env);

  const tableExists = await dynamoTableExists(
    options.dynamoClient,
    migrationsTableName,
  );
  if (!tableExists) {
    const reason = `Migrations ledger table ${migrationsTableName} does not exist`;
    logger.error(reason);
    const markdown = buildMigrationSummaryMarkdown({
      title: `DynamoDB migration lock recovery (${options.mode})`,
      environmentSlug: options.env.slug,
      rows: [],
      notes: [reason],
    });
    finalizeRun({
      markdown,
      artifactsDir,
      artifact: {
        title: `DynamoDB migration lock recovery (${options.mode})`,
        environmentSlug: options.env.slug,
        mode: options.mode,
        generatedAt: new Date().toISOString(),
        exitCode: 1,
        rows: [],
        notes: [reason],
      },
    });
    return { exitCode: 1, rows: [], markdown };
  }

  const recoveredAt = new Date().toISOString();
  const result = await recoverMigrationLock(
    options.docClient,
    migrationsTableName,
    {
      migrationId: options.migrationId,
      mode: options.mode,
      recoveredAt,
      recoveredBy:
        options.recoveredBy ?? process.env.GITHUB_ACTOR ?? process.env.USER,
    },
  );

  if (result.outcome === "rejected") {
    logger.error(result.reason);
    const markdown = buildMigrationSummaryMarkdown({
      title: `DynamoDB migration lock recovery (${options.mode})`,
      environmentSlug: options.env.slug,
      rows: [
        {
          migrationId: options.migrationId,
          phase: "—",
          risk: "low",
          mode: "skipped",
          status: `rejected-${result.existingStatus}`,
          statsSummary: result.reason,
        },
      ],
      notes: [result.reason],
    });
    finalizeRun({
      markdown,
      artifactsDir,
      artifact: {
        title: `DynamoDB migration lock recovery (${options.mode})`,
        environmentSlug: options.env.slug,
        mode: options.mode,
        generatedAt: recoveredAt,
        exitCode: 1,
        rows: [
          {
            migrationId: options.migrationId,
            phase: "—",
            risk: "low",
            mode: "skipped",
            status: `rejected-${result.existingStatus}`,
            statsSummary: result.reason,
          },
        ],
        notes: [result.reason],
      },
    });
    return { exitCode: 1, rows: [], markdown };
  }

  const note = `Recovered ${options.migrationId} from running → ${result.nextStatus} via ${options.mode}`;
  logger.info(note);
  const row: MigrationResultRow = {
    migrationId: options.migrationId,
    phase: "—",
    risk: "low",
    mode: "skipped",
    status: `recovered-${result.nextStatus}`,
    statsSummary: note,
  };
  const markdown = buildMigrationSummaryMarkdown({
    title: `DynamoDB migration lock recovery (${options.mode})`,
    environmentSlug: options.env.slug,
    rows: [row],
    notes: [note],
  });
  finalizeRun({
    markdown,
    artifactsDir,
    artifact: {
      title: `DynamoDB migration lock recovery (${options.mode})`,
      environmentSlug: options.env.slug,
      mode: options.mode,
      generatedAt: recoveredAt,
      exitCode: 0,
      rows: [row],
      notes: [note],
    },
  });
  return { exitCode: 0, rows: [row], markdown };
}

export type RunMigrationsOptions = {
  phase: MigrationPhase;
  mode: "dry-run" | "apply";
  risk?: MigrationRisk;
  id?: string;
  /** When true (default for deploy workflows), never apply high-risk migrations. */
  autoApplyOnlyLowRisk?: boolean;
  env: MigrationRunnerEnvironment;
  dynamoClient?: DynamoDBClientType;
  docClient?: DynamoDBDocumentClient;
  logger?: MigrationRunnerLogger;
  artifactsDir?: string;
  gitSha?: string;
};

export type RunMigrationsResult = {
  exitCode: number;
  rows: MigrationResultRow[];
  markdown: string;
};

export async function runMigrations(
  options: RunMigrationsOptions,
): Promise<RunMigrationsResult> {
  const logger = options.logger ?? defaultLogger;
  const dynamoClient = options.dynamoClient ?? dynamoDBClient;
  const docClient = options.docClient ?? defaultDocClient;
  const autoApplyOnlyLowRisk = options.autoApplyOnlyLowRisk ?? false;

  const artifactsDir = options.artifactsDir;
  await ensureMigrationArtifactsDir(artifactsDir);

  const migrationsTableName = resolveMigrationsTableName(options.env);
  const migrationsTableExists = await dynamoTableExists(
    dynamoClient,
    migrationsTableName,
  );
  const domainTablesExist = await anyDomainTableExists(
    dynamoClient,
    options.env,
  );

  const allMigrations = await loadAllMigrations();
  let phaseMigrations = allMigrations
    .map((entry) => entry.migration)
    .filter((migration) => migration.phase === options.phase);

  // Deploy auto-runs keep high-risk visible as skipped notes; targeted/manual
  // runs filter by risk when requested.
  if (options.risk && !autoApplyOnlyLowRisk) {
    phaseMigrations = phaseMigrations.filter(
      (migration) => migration.risk === options.risk,
    );
  }

  if (options.id) {
    phaseMigrations = phaseMigrations.filter(
      (migration) => migration.id === options.id,
    );
    if (phaseMigrations.length === 0) {
      const reason = `No migration found for id \`${options.id}\` with phase \`${options.phase}\`${options.risk ? ` and risk \`${options.risk}\`` : ""}`;
      logger.error(reason);
      const markdown = buildMigrationSummaryMarkdown({
        title: `DynamoDB migrations (${options.phase})`,
        environmentSlug: options.env.slug,
        phase: options.phase,
        rows: [],
        notes: [reason],
      });
      finalizeRun({
        markdown,
        artifactsDir,
        artifact: {
          title: `DynamoDB migrations (${options.phase})`,
          environmentSlug: options.env.slug,
          phase: options.phase,
          mode: options.mode,
          risk: options.risk,
          generatedAt: new Date().toISOString(),
          exitCode: 1,
          rows: [],
          notes: [reason],
        },
      });
      return { exitCode: 1, rows: [], markdown };
    }
  }

  if (options.phase === "pre-deploy" && options.mode === "apply") {
    const readiness = evaluatePreDeployLedgerReadiness({
      migrationsTableExists,
      domainTablesExist,
      preDeployMigrationCount: phaseMigrations.length,
      ephemeralPrBranchStack: isEphemeralPrBranchStack(options.env),
    });
    if (readiness.action === "no-op") {
      const markdown = buildMigrationSummaryMarkdown({
        title: "DynamoDB migrations (pre-deploy)",
        environmentSlug: options.env.slug,
        phase: options.phase,
        rows: [],
        notes: [readiness.reason],
      });
      logger.info(readiness.reason);
      finalizeRun({
        markdown,
        artifactsDir,
        artifact: {
          title: "DynamoDB migrations (pre-deploy)",
          environmentSlug: options.env.slug,
          phase: options.phase,
          mode: options.mode,
          risk: options.risk,
          generatedAt: new Date().toISOString(),
          exitCode: 0,
          rows: [],
          notes: [readiness.reason],
        },
      });
      return { exitCode: 0, rows: [], markdown };
    }
    if (readiness.action === "fail") {
      logger.error(readiness.reason);
      const markdown = buildMigrationSummaryMarkdown({
        title: "DynamoDB migrations (pre-deploy)",
        environmentSlug: options.env.slug,
        phase: options.phase,
        rows: [],
        notes: [readiness.reason],
      });
      finalizeRun({
        markdown,
        artifactsDir,
        artifact: {
          title: "DynamoDB migrations (pre-deploy)",
          environmentSlug: options.env.slug,
          phase: options.phase,
          mode: options.mode,
          risk: options.risk,
          generatedAt: new Date().toISOString(),
          exitCode: 1,
          rows: [],
          notes: [readiness.reason],
        },
      });
      return { exitCode: 1, rows: [], markdown };
    }
  }

  if (options.mode === "apply" && !migrationsTableExists) {
    const reason = `Migrations ledger table ${migrationsTableName} does not exist`;
    logger.error(reason);
    const markdown = buildMigrationSummaryMarkdown({
      title: `DynamoDB migrations (${options.phase})`,
      environmentSlug: options.env.slug,
      phase: options.phase,
      rows: [],
      notes: [reason],
    });
    finalizeRun({
      markdown,
      artifactsDir,
      artifact: {
        title: `DynamoDB migrations (${options.phase})`,
        environmentSlug: options.env.slug,
        phase: options.phase,
        mode: options.mode,
        risk: options.risk,
        generatedAt: new Date().toISOString(),
        exitCode: 1,
        rows: [],
        notes: [reason],
      },
    });
    return { exitCode: 1, rows: [], markdown };
  }

  const rows: MigrationResultRow[] = [];
  const notes: string[] = [];
  let exitCode = 0;

  for (const migration of phaseMigrations) {
    if (autoApplyOnlyLowRisk && migration.risk === "high") {
      notes.push(
        `Skipped high-risk migration \`${migration.id}\` (manual workflow_dispatch dry-run → owner approval → apply)`,
      );
      rows.push({
        migrationId: migration.id,
        phase: migration.phase,
        risk: migration.risk,
        mode: "skipped",
        status: "manual-required",
        statsSummary: "—",
      });
      continue;
    }

    const result = await runSingleMigration({
      migration,
      mode: options.mode,
      env: options.env,
      docClient,
      dynamoClient,
      migrationsTableName,
      logger,
      artifactsDir,
      gitSha: options.gitSha ?? process.env.GITHUB_SHA,
    });
    rows.push(result.row);
    if (result.exitCode !== 0) {
      exitCode = result.exitCode;
      notes.push(
        `Stopped ${options.phase} phase after migration \`${migration.id}\` failed; later migrations in this phase were not run.`,
      );
      break;
    }
  }

  const markdown = buildMigrationSummaryMarkdown({
    title: `DynamoDB migrations (${options.phase})`,
    environmentSlug: options.env.slug,
    phase: options.phase,
    rows,
    notes: notes.length > 0 ? notes : undefined,
  });
  finalizeRun({
    markdown,
    artifactsDir,
    artifact: {
      title: `DynamoDB migrations (${options.phase})`,
      environmentSlug: options.env.slug,
      phase: options.phase,
      mode: options.mode,
      risk: options.risk,
      generatedAt: new Date().toISOString(),
      exitCode,
      rows,
      notes: notes.length > 0 ? notes : undefined,
    },
  });
  return { exitCode, rows, markdown };
}

function finalizeRun(options: {
  markdown: string;
  artifactsDir: string | undefined;
  artifact: Parameters<typeof writeMigrationArtifacts>[0]["artifact"];
}): void {
  appendGithubStepSummary(options.markdown);
  writeMigrationArtifacts({
    artifactsDir: options.artifactsDir,
    artifact: options.artifact,
    markdown: options.markdown,
  });
}

export { MigrationLedgerConflictError };

/** @deprecated Prefer runMigrations — kept for clearer deploy-phase call sites. */
export async function runDeployPhase(
  options: Omit<RunMigrationsOptions, "mode" | "autoApplyOnlyLowRisk"> & {
    autoApplyOnlyLowRisk?: boolean;
  },
): Promise<RunMigrationsResult> {
  return runMigrations({
    ...options,
    mode: "apply",
    autoApplyOnlyLowRisk: options.autoApplyOnlyLowRisk ?? true,
    risk: options.risk ?? "low",
  });
}
