import {
  computeMigrationsTableName,
  computeSamsDataTableName,
} from "@lib/db/env";
import { getSanitizedBranch } from "@utils/deploy-branch";
import { getCdkNaming } from "@utils/cdk-naming";

export type RunnerEnvironmentName = "dev" | "prod";

export type MigrationRunnerEnvironment = {
  environment: RunnerEnvironmentName;
  branch: string;
  isProd: boolean;
  slug: string;
  samsDataTableName: string;
  migrationsTableName: string;
};

export function parseRunnerEnvironment(
  value: string | undefined,
): RunnerEnvironmentName {
  if (value === "prod" || value === "dev") {
    return value;
  }
  throw new Error(`environment must be "dev" or "prod" (got ${value ?? ""})`);
}

export function createRunnerEnvironment(
  environmentInput?: string,
): MigrationRunnerEnvironment {
  const environment = parseRunnerEnvironment(
    environmentInput ?? process.env.CDK_ENVIRONMENT ?? "dev",
  );
  const isProd = environment === "prod";
  const branch = getSanitizedBranch();
  const { envLabel } = getCdkNaming(isProd, branch);

  return {
    environment,
    branch,
    isProd,
    slug: envLabel,
    samsDataTableName: computeSamsDataTableName(environment, branch),
    migrationsTableName: computeMigrationsTableName(environment, branch),
  };
}
