import {
  DescribeTableCommand,
  ResourceNotFoundException,
  type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { isEphemeralBranchStack } from "@utils/cdk-deploy";
import type { MigrationRunnerEnvironment } from "./resolve-runner-environment";

export function isEphemeralPrBranchStack(
  env: MigrationRunnerEnvironment,
): boolean {
  return isEphemeralBranchStack({
    isProd: env.isProd,
    branch: env.branch,
  });
}

export async function dynamoTableExists(
  dynamoClient: DynamoDBClient,
  tableName: string,
): Promise<boolean> {
  try {
    await dynamoClient.send(new DescribeTableCommand({ TableName: tableName }));
    return true;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      return false;
    }
    throw error;
  }
}

/** Ledger rows live in SamsDataTable (`pk = MIGRATION#<id>`, `sk = MIGRATION`). */
export function resolveLedgerTableName(
  env: MigrationRunnerEnvironment,
): string {
  return env.samsDataTableName;
}

export function resolveDomainTableNames(
  env: MigrationRunnerEnvironment,
): string[] {
  return [env.samsDataTableName];
}

/** True when at least one domain table exists (stack was deployed before). */
export async function anyDomainTableExists(
  dynamoClient: DynamoDBClient,
  env: MigrationRunnerEnvironment,
): Promise<boolean> {
  for (const tableName of resolveDomainTableNames(env)) {
    if (await dynamoTableExists(dynamoClient, tableName)) {
      return true;
    }
  }
  return false;
}

export type PreDeployLedgerReadiness =
  | { action: "proceed" }
  | { action: "no-op"; reason: string }
  | { action: "fail"; reason: string };

/**
 * Pre-deploy bootstrap: before SamsDataTable exists, avoid failing fresh
 * stacks. Ledger items are stored in the same single table, so existence of
 * SamsDataTable means ledger storage is available.
 */
export function evaluatePreDeployLedgerReadiness(options: {
  samsDataTableExists: boolean;
  preDeployMigrationCount: number;
  /** When true, missing table on a not-yet-deployed branch stack skips pre-deploy until CDK creates it. */
  ephemeralPrBranchStack?: boolean;
}): PreDeployLedgerReadiness {
  if (options.samsDataTableExists) {
    return { action: "proceed" };
  }

  if (options.preDeployMigrationCount === 0) {
    return {
      action: "no-op",
      reason:
        "No pre-deploy migrations registered and SamsDataTable does not exist yet",
    };
  }

  if (options.ephemeralPrBranchStack) {
    return {
      action: "no-op",
      reason:
        "Ephemeral branch stack does not have SamsDataTable yet; skipping pre-deploy until CDK creates it",
    };
  }

  return {
    action: "no-op",
    reason:
      "SamsDataTable does not exist yet (fresh stack bootstrap); skipping pre-deploy until CDK creates it",
  };
}
