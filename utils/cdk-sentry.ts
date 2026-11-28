/**
 * Sentry DSN injected into sync Lambdas at deploy time (`SENTRY_DSN` on the function).
 * Set when running CDK (for example via Varlock or CI secrets). Empty means Sentry stays disabled.
 */
export function cdkSentryDsn(): string {
  return process.env.SENTRY_DSN?.trim() ?? "";
}
