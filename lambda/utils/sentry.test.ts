import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wrapHandler = vi.fn((handler: unknown) => handler);
const init = vi.fn();

vi.mock("@sentry/aws-serverless", () => ({
  init,
  wrapHandler,
}));

describe("lambda/utils/sentry", () => {
  const originalSentryDsn = process.env.SENTRY_DSN;
  const originalCdkEnvironment = process.env.CDK_ENVIRONMENT;

  beforeEach(() => {
    init.mockClear();
    wrapHandler.mockClear();
    vi.resetModules();
  });

  afterEach(() => {
    process.env.SENTRY_DSN = originalSentryDsn;
    process.env.CDK_ENVIRONMENT = originalCdkEnvironment;
    vi.resetModules();
  });

  it("initializes Sentry disabled when SENTRY_DSN is empty", async () => {
    process.env.SENTRY_DSN = "";
    Reflect.deleteProperty(process.env, "CDK_ENVIRONMENT");

    await import("./sentry");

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

    await import("./sentry");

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

    await import("./sentry");

    expect(init).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: "dev",
      }),
    );
  });

  it("delegates to Sentry.wrapHandler with captureTimeoutWarning enabled", async () => {
    process.env.SENTRY_DSN = "";
    const { SENTRY_CAPTURE_TIMEOUT_WARNING, wrapLambdaHandler } =
      await import("./sentry");
    const inner = vi.fn(async () => ({ ok: true }));

    const wrapped = wrapLambdaHandler(inner);
    await wrapped({}, {} as never, () => undefined);

    expect(wrapHandler).toHaveBeenCalledWith(inner, {
      captureTimeoutWarning: SENTRY_CAPTURE_TIMEOUT_WARNING,
    });
    expect(SENTRY_CAPTURE_TIMEOUT_WARNING).toBe(true);
    expect(inner).toHaveBeenCalledOnce();
  });
});
