/**
 * Whether the environment-scoped Monitoring stack should be part of an app deploy.
 *
 * Prod always gets it; dev only on shared-dev (empty branch / main).
 * Feature-branch deploys skip it because monitoring is not needed in dev sandboxes.
 */
export function shouldDeployMonitoringStack(args: {
  isProd: boolean;
  branch: string;
}): boolean {
  return args.isProd || !args.branch;
}

/**
 * Ephemeral per-PR branch stacks in the dev account (not prod, not shared-dev main).
 * Used by the migration runner to skip cleanly when the ledger table is not yet provisioned.
 */
export function isEphemeralBranchStack(args: {
  isProd: boolean;
  branch: string;
}): boolean {
  return !args.isProd && Boolean(args.branch);
}
