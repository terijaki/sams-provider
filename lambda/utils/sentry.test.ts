import { describe, expect, it, vi } from "vitest";

const wrapHandler = vi.fn((handler: unknown) => handler);

vi.mock("@sentry/aws-serverless", () => ({
  init: vi.fn(),
  wrapHandler,
  captureConsoleIntegration: vi.fn(() => ({})),
}));

describe("wrapLambdaHandler", () => {
  it("delegates to Sentry.wrapHandler with captureTimeoutWarning enabled", async () => {
    const { SENTRY_CAPTURE_TIMEOUT_WARNING, wrapLambdaHandler } = await import("./sentry");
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
