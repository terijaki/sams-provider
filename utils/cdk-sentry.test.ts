import { afterEach, describe, expect, it } from "vitest";
import { cdkSentryDsn } from "./cdk-sentry";

describe("cdkSentryDsn", () => {
  afterEach(() => {
    delete process.env.SENTRY_DSN;
  });

  it("returns trimmed DSN from the deploy environment", () => {
    process.env.SENTRY_DSN = "  https://example.ingest.sentry.io/1  ";
    expect(cdkSentryDsn()).toBe("https://example.ingest.sentry.io/1");
  });

  it("returns empty string when unset", () => {
    expect(cdkSentryDsn()).toBe("");
  });
});
