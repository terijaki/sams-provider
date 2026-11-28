/**
 * Sentry DSN for sync Lambdas (`SENTRY_DSN` on the function). The value is a
 * public Sentry client key (same pattern as sister club repos), committed in
 * `SAMS_PROVIDER_SENTRY_DSN`. CDK copies the result of `cdkSentryDsn()` into
 * each Lambda environment.
 *
 * - Default: `SAMS_PROVIDER_SENTRY_DSN` (Sentry org volleyballclub-mullheim-ev, project sams-provider).
 * - Override: non-empty trimmed `process.env.SENTRY_DSN` wins at synth/deploy time.
 * - Opt-out: `SENTRY_DSN=off` yields an empty string so Sentry stays disabled (local synth).
 */
export const SAMS_PROVIDER_SENTRY_DSN =
  "https://3b75b108d1f03585a258a65413f0148f@o4509428230979584.ingest.de.sentry.io/4512509567303760" as const;

export function cdkSentryDsn(): string {
  const fromEnv = process.env.SENTRY_DSN?.trim();
  if (fromEnv === "off") {
    return "";
  }
  if (fromEnv) {
    return fromEnv;
  }
  return SAMS_PROVIDER_SENTRY_DSN;
}
