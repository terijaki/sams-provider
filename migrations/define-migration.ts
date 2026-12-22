import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type MigrationPhase = "pre-deploy" | "post-deploy";
export type MigrationRisk = "low" | "high";

export type MigrationStats = Record<string, unknown>;

export type MigrationRunResult = {
  stats: MigrationStats;
};

export type MigrationLogger = {
  info: (message: string, extra?: Record<string, unknown>) => void;
  warn: (message: string, extra?: Record<string, unknown>) => void;
  error: (message: string, extra?: Record<string, unknown>) => void;
};

export type MigrationTables = {
  /** Single-table name (`SamsDataTable`); also holds migration ledger rows. */
  samsData: string;
};

export type MigrationContext = {
  docClient: DynamoDBDocumentClient;
  environment: "dev" | "prod";
  branch: string;
  tables: MigrationTables;
  logger: MigrationLogger;
  /** When set, migrations may write reports for CI artifact upload. */
  artifactsDir: string | undefined;
};

export type MigrationHandler = (
  ctx: MigrationContext,
) => Promise<MigrationRunResult>;

type MigrationBase = {
  id: string;
  phase: MigrationPhase;
  description: string;
  dryRun: MigrationHandler;
  apply: MigrationHandler;
};

export type LowRiskMigrationDefinition = MigrationBase & {
  risk: "low";
  reason?: string;
};

export type HighRiskMigrationDefinition = MigrationBase & {
  risk: "high";
  reason: string;
};

export type MigrationDefinition =
  LowRiskMigrationDefinition | HighRiskMigrationDefinition;

export type DefinedMigration = MigrationDefinition;

export function defineMigration<T extends MigrationDefinition>(
  definition: T,
): T {
  if (!definition.id.trim()) {
    throw new Error("Migration id must be a non-empty string");
  }
  if (!definition.description.trim()) {
    throw new Error(
      `Migration ${definition.id}: description must be non-empty`,
    );
  }
  if (definition.risk === "high" && !definition.reason?.trim()) {
    throw new Error(
      `Migration ${definition.id}: reason is required for high-risk migrations (explain risk and rollback)`,
    );
  }
  if (
    typeof definition.dryRun !== "function" ||
    typeof definition.apply !== "function"
  ) {
    throw new Error(
      `Migration ${definition.id}: dryRun and apply must be functions`,
    );
  }

  return definition;
}

export function isDefinedMigration(value: unknown): value is DefinedMigration {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.risk !== "low" && record.risk !== "high") {
    return false;
  }
  if (record.phase !== "pre-deploy" && record.phase !== "post-deploy") {
    return false;
  }
  if (typeof record.id !== "string" || !record.id.trim()) {
    return false;
  }
  if (typeof record.description !== "string" || !record.description.trim()) {
    return false;
  }
  if (
    typeof record.dryRun !== "function" ||
    typeof record.apply !== "function"
  ) {
    return false;
  }
  if (record.risk === "high") {
    return typeof record.reason === "string" && record.reason.trim().length > 0;
  }
  return true;
}
