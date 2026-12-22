import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

const wrapHandler = mock((handler: unknown) => handler);
const init = mock(() => {});

mock.module("@sentry/aws-serverless", () => ({
  init,
  wrapHandler,
}));

/** Bust ESM module cache so top-level Sentry.init re-runs per case. */
let sentryImportGeneration = 0;

async function importSentryModule() {
  return import(`./sentry.ts?test=${++sentryImportGeneration}`);
}

describe("lambda/utils/sentry", () => {
  const originalSentryDsn = process.env.SENTRY_DSN;
  const originalCdkEnvironment = process.env.CDK_ENVIRONMENT;

  beforeEach(() => {
    init.mockClear();
    wrapHandler.mockClear();
  });

  afterEach(() => {
    process.env.SENTRY_DSN = originalSentryDsn;
    process.env.CDK_ENVIRONMENT = originalCdkEnvironment;
  });

  it("initializes Sentry disabled when SENTRY_DSN is empty", async () => {
    process.env.SENTRY_DSN = "";
    Reflect.deleteProperty(process.env, "CDK_ENVIRONMENT");

    await importSentryModule();

    expect(init).toHaveBeenCalledOnce();
    expect(init).toHaveBeenCalledWith({
      dsn: undefined,
      environment: "dev",
      enabled: false,
    });
  });

  it("initializes Sentry with tracesSampleRate when DSN is set", async () => {
    process.env.SENTRY_DSN = "https://example.ingest.sentry.io/1";
    process.env.CDK_ENVIRONMENT = "prod";

    await importSentryModule();

    expect(init).toHaveBeenCalledWith({
      dsn: "https://example.ingest.sentry.io/1",
      environment: "prod",
      enabled: true,
      tracesSampleRate: 0.2,
    });
  });

  it("tags Sentry environment from CDK_ENVIRONMENT", async () => {
    process.env.SENTRY_DSN = "https://example.ingest.sentry.io/1";
    process.env.CDK_ENVIRONMENT = "dev";

    await importSentryModule();

    expect(init).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: "dev",
      }),
    );
  });

  it("delegates to Sentry.wrapHandler with captureTimeoutWarning enabled", async () => {
    process.env.SENTRY_DSN = "";
    const { SENTRY_CAPTURE_TIMEOUT_WARNING, wrapLambdaHandler } =
      await importSentryModule();
    const inner = mock(async () => ({ ok: true }));

    const wrapped = wrapLambdaHandler(inner);
    await wrapped({}, {} as never, () => undefined);

    expect(wrapHandler).toHaveBeenCalledWith(inner, {
      captureTimeoutWarning: SENTRY_CAPTURE_TIMEOUT_WARNING,
    });
    expect(SENTRY_CAPTURE_TIMEOUT_WARNING).toBe(true);
    expect(inner).toHaveBeenCalledOnce();
  });
});
