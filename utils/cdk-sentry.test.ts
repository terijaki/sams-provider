import { afterEach, describe, expect, it } from "bun:test";
import { cdkSentryDsn, SAMS_PROVIDER_SENTRY_DSN } from "./cdk-sentry";

describe("cdkSentryDsn", () => {
  afterEach(() => {
    Reflect.deleteProperty(process.env, "SENTRY_DSN");
  });

  it("returns the committed default DSN when unset", () => {
    expect(cdkSentryDsn()).toBe(SAMS_PROVIDER_SENTRY_DSN);
  });

  it("returns trimmed DSN from the deploy environment when set", () => {
    process.env.SENTRY_DSN = "  https://example.ingest.sentry.io/1  ";
    expect(cdkSentryDsn()).toBe("https://example.ingest.sentry.io/1");
  });

  it('returns empty string when SENTRY_DSN is "off"', () => {
    process.env.SENTRY_DSN = "off";
    expect(cdkSentryDsn()).toBe("");
  });
});
