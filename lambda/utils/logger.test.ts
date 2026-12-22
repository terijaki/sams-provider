import { afterEach, describe, expect, it, vi } from "vitest";
import { createLambdaLogger } from "./logger";

describe("createLambdaLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes structured JSON with level, service, and message", () => {
    const infoSpy = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    const logger = createLambdaLogger("teams-sync");

    logger.info("Teams sync completed", { clubsSynced: 2 });

    expect(infoSpy).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(infoSpy.mock.calls[0]?.[0])) as {
      timestamp: string;
      level: string;
      service: string;
      message: string;
      clubsSynced: number;
    };
    expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(payload).toMatchObject({
      level: "info",
      service: "teams-sync",
      message: "Teams sync completed",
      clubsSynced: 2,
    });
  });

  it("serializes Error values in context", () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const logger = createLambdaLogger("associations-sync");
    const failure = new Error("sync blew up");

    logger.error("Associations sync failed", { error: failure });

    const payload = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as {
      error: { name: string; message: string };
    };
    expect(payload.error).toMatchObject({
      name: "Error",
      message: "sync blew up",
    });
  });
});
