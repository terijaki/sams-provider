import { describe, expect, it } from "vite-plus/test";
import {
  addDaysUtc,
  addMinutes,
  diffMinutes,
  isAfter,
  isBefore,
  matchWallClockToIso,
  parseIsoInstant,
  parseMatchWallClock,
  subtractDaysUtc,
} from "./wall-clock";

describe("wall-clock date helpers", () => {
  it("parses SAMS date/time as UTC wall clock", () => {
    expect(parseMatchWallClock("2026-08-27", "14:00").toISOString()).toBe(
      "2026-08-27T14:00:00.000Z",
    );
    expect(parseMatchWallClock("2026-08-27").toISOString()).toBe("2026-08-27T00:00:00.000Z");
  });

  it("rejects malformed date or time input", () => {
    expect(() => parseMatchWallClock("08-27-2026", "14:00")).toThrow(/Invalid match date/);
    expect(() => parseMatchWallClock("2026-08-27", "14:00:00")).toThrow(/Invalid match time/);
  });

  it("converts match wall clock to ISO", () => {
    expect(matchWallClockToIso("2026-09-10", "18:00")).toBe("2026-09-10T18:00:00.000Z");
  });

  it("parses ISO instants used for scheduled starts", () => {
    const instant = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(instant.toISOString()).toBe("2026-08-27T14:00:00.000Z");
    expect(() => parseIsoInstant("not-a-date")).toThrow(/Invalid ISO timestamp/);
  });

  it("adds and subtracts whole UTC days across month boundaries", () => {
    const anchor = parseIsoInstant("2026-01-31T12:00:00.000Z");
    expect(addDaysUtc(anchor, 1).toISOString()).toBe("2026-02-01T12:00:00.000Z");
    expect(subtractDaysUtc(anchor, 31).toISOString()).toBe("2025-12-31T12:00:00.000Z");
  });

  it("adds minutes and computes signed minute differences", () => {
    const start = parseIsoInstant("2026-08-27T14:00:00.000Z");
    const now = parseIsoInstant("2026-08-27T14:30:00.000Z");
    expect(addMinutes(now, 15).toISOString()).toBe("2026-08-27T14:45:00.000Z");
    expect(diffMinutes(start, now)).toBe(-30);
    expect(diffMinutes(now, start)).toBe(30);
  });

  it("compares instants with isBefore and isAfter", () => {
    const earlier = parseIsoInstant("2026-08-27T12:00:00.000Z");
    const later = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(isBefore(earlier, later)).toBe(true);
    expect(isAfter(later, earlier)).toBe(true);
    expect(isBefore(later, earlier)).toBe(false);
  });
});
