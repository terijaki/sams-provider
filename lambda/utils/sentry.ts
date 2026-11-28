import * as Sentry from "@sentry/aws-serverless";
import type { Handler } from "aws-lambda";

const sentryDsn = process.env.SENTRY_DSN?.trim() ?? "";
const sentryEnvironment = process.env.CDK_ENVIRONMENT || "dev";

Sentry.init({
  dsn: sentryDsn || undefined,
  environment: sentryEnvironment,
  enabled: Boolean(sentryDsn),
  tracesSampleRate: 0.2,
  integrations: [Sentry.captureConsoleIntegration({ levels: ["error"] })],
});

export const SENTRY_CAPTURE_TIMEOUT_WARNING = true as const;

export function wrapLambdaHandler<TEvent, TResult>(
  handler: Handler<TEvent, TResult>,
): Handler<TEvent, TResult> {
  return Sentry.wrapHandler(handler, {
    captureTimeoutWarning: SENTRY_CAPTURE_TIMEOUT_WARNING,
  });
}

export { Sentry };
