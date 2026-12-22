import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { migrationLedgerPk, SK_MIGRATION } from "@lib/db/key-constants";
import type {
  MigrationPhase,
  MigrationRisk,
  MigrationStats,
} from "./define-migration";

export type MigrationLedgerStatus = "running" | "done" | "failed";

export type MigrationLedgerItem = {
  pk: string;
  sk: string;
  migrationId: string;
  status: MigrationLedgerStatus;
  phase: MigrationPhase;
  risk: MigrationRisk;
  startedAt: string;
  appliedAt?: string;
  failedAt?: string;
  gitSha?: string;
  stats?: MigrationStats;
  error?: string;
  recoveredAt?: string;
  recoveredBy?: string;
  recoveryMode?: "unlock" | "reset-lock" | "mark-done";
};

export function migrationLedgerKey(migrationId: string): {
  pk: string;
  sk: string;
} {
  return {
    pk: migrationLedgerPk(migrationId),
    sk: SK_MIGRATION,
  };
}

export class MigrationLedgerConflictError extends Error {
  readonly migrationId: string;
  readonly existingStatus: MigrationLedgerStatus | "missing";

  constructor(
    message: string,
    migrationId: string,
    existingStatus: MigrationLedgerStatus | "missing",
  ) {
    super(message);
    this.name = "MigrationLedgerConflictError";
    this.migrationId = migrationId;
    this.existingStatus = existingStatus;
  }
}

export async function getLedgerItem(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  migrationId: string,
): Promise<MigrationLedgerItem | undefined> {
  const response = await docClient.send(
    new GetCommand({
      TableName: tableName,
      Key: migrationLedgerKey(migrationId),
      ConsistentRead: true,
    }),
  );
  return response.Item as MigrationLedgerItem | undefined;
}

export type AcquireLockResult =
  | { outcome: "acquired" }
  | { outcome: "already-done" }
  | { outcome: "blocked-running" };

export async function acquireMigrationLock(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  options: {
    migrationId: string;
    phase: MigrationPhase;
    risk: MigrationRisk;
    gitSha?: string;
    startedAt: string;
  },
): Promise<AcquireLockResult> {
  const existing = await getLedgerItem(
    docClient,
    tableName,
    options.migrationId,
  );
  if (existing?.status === "done") {
    return { outcome: "already-done" };
  }
  if (existing?.status === "running") {
    return { outcome: "blocked-running" };
  }

  const key = migrationLedgerKey(options.migrationId);
  const item: MigrationLedgerItem = {
    ...key,
    migrationId: options.migrationId,
    status: "running",
    phase: options.phase,
    risk: options.risk,
    startedAt: options.startedAt,
    gitSha: options.gitSha,
  };

  try {
    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: item,
        ConditionExpression: "attribute_not_exists(pk) OR #status = :failed",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":failed": "failed" },
      }),
    );
    return { outcome: "acquired" };
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      const after = await getLedgerItem(
        docClient,
        tableName,
        options.migrationId,
      );
      if (after?.status === "done") {
        return { outcome: "already-done" };
      }
      if (after?.status === "running") {
        return { outcome: "blocked-running" };
      }
      throw new MigrationLedgerConflictError(
        `Could not acquire migration lock for ${options.migrationId} (concurrent update)`,
        options.migrationId,
        after?.status ?? "missing",
      );
    }
    throw error;
  }
}

export async function markMigrationDone(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  migrationId: string,
  options: { appliedAt: string; stats: MigrationStats },
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: tableName,
      Key: migrationLedgerKey(migrationId),
      ConditionExpression: "#status = :running",
      UpdateExpression:
        "SET #status = :done, appliedAt = :appliedAt, stats = :stats REMOVE #err, failedAt",
      ExpressionAttributeNames: { "#status": "status", "#err": "error" },
      ExpressionAttributeValues: {
        ":running": "running",
        ":done": "done",
        ":appliedAt": options.appliedAt,
        ":stats": options.stats,
      },
    }),
  );
}

export async function markMigrationFailed(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  migrationId: string,
  options: { failedAt: string; error: string },
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: tableName,
      Key: migrationLedgerKey(migrationId),
      ConditionExpression: "#status = :running",
      UpdateExpression:
        "SET #status = :failed, failedAt = :failedAt, #err = :error",
      ExpressionAttributeNames: { "#status": "status", "#err": "error" },
      ExpressionAttributeValues: {
        ":running": "running",
        ":failed": "failed",
        ":failedAt": options.failedAt,
        ":error": options.error,
      },
    }),
  );
}

export type LedgerRecoveryMode = "unlock" | "reset-lock" | "mark-done";

export type RecoverLedgerResult =
  | {
      outcome: "recovered";
      previousStatus: "running";
      nextStatus: "failed" | "done";
    }
  | {
      outcome: "rejected";
      reason: string;
      existingStatus: MigrationLedgerStatus | "missing";
    };

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    error instanceof ConditionalCheckFailedException ||
    (error instanceof Error && error.name === "ConditionalCheckFailedException")
  );
}

/**
 * Operator recovery for a stuck `running` lock. Uses a conditional update so a
 * `done` (or already-reset) row cannot be overwritten. Does not re-run apply.
 */
export async function recoverMigrationLock(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  options: {
    migrationId: string;
    mode: LedgerRecoveryMode;
    recoveredAt: string;
    recoveredBy?: string;
  },
): Promise<RecoverLedgerResult> {
  const existing = await getLedgerItem(
    docClient,
    tableName,
    options.migrationId,
  );
  if (!existing) {
    return {
      outcome: "rejected",
      reason: `No ledger row for ${options.migrationId}`,
      existingStatus: "missing",
    };
  }
  if (existing.status !== "running") {
    return {
      outcome: "rejected",
      reason: `Ledger row for ${options.migrationId} is ${existing.status}, not running`,
      existingStatus: existing.status,
    };
  }

  const recoveredBy = options.recoveredBy ?? "unknown";
  const unlockMode = options.mode === "mark-done" ? "mark-done" : options.mode;
  const key = migrationLedgerKey(options.migrationId);

  try {
    if (options.mode === "mark-done") {
      await docClient.send(
        new UpdateCommand({
          TableName: tableName,
          Key: key,
          ConditionExpression: "#status = :running",
          UpdateExpression:
            "SET #status = :done, appliedAt = :appliedAt, recoveredAt = :recoveredAt, recoveredBy = :recoveredBy, recoveryMode = :recoveryMode REMOVE #err, failedAt",
          ExpressionAttributeNames: { "#status": "status", "#err": "error" },
          ExpressionAttributeValues: {
            ":running": "running",
            ":done": "done",
            ":appliedAt": options.recoveredAt,
            ":recoveredAt": options.recoveredAt,
            ":recoveredBy": recoveredBy,
            ":recoveryMode": unlockMode,
          },
        }),
      );
      return {
        outcome: "recovered",
        previousStatus: "running",
        nextStatus: "done",
      };
    }

    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        ConditionExpression: "#status = :running",
        UpdateExpression:
          "SET #status = :failed, failedAt = :failedAt, #err = :error, recoveredAt = :recoveredAt, recoveredBy = :recoveredBy, recoveryMode = :recoveryMode",
        ExpressionAttributeNames: { "#status": "status", "#err": "error" },
        ExpressionAttributeValues: {
          ":running": "running",
          ":failed": "failed",
          ":failedAt": options.recoveredAt,
          ":error": `operator ${options.mode}: lock reset for retry`,
          ":recoveredAt": options.recoveredAt,
          ":recoveredBy": recoveredBy,
          ":recoveryMode": unlockMode,
        },
      }),
    );
    return {
      outcome: "recovered",
      previousStatus: "running",
      nextStatus: "failed",
    };
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      const after = await getLedgerItem(
        docClient,
        tableName,
        options.migrationId,
      );
      return {
        outcome: "rejected",
        reason: `Ledger row for ${options.migrationId} is no longer running (now ${after?.status ?? "missing"})`,
        existingStatus: after?.status ?? "missing",
      };
    }
    throw error;
  }
}
