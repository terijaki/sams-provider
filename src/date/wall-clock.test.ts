import { describe, expect, it } from "vite-plus/test";
import {
  addDaysUtc,
  addMinutes,
  diffMinutes,
  isAfter,
  isBefore,
  isInvalidDate,
  matchWallClockToIso,
  parseIsoInstant,
  parseMatchWallClock,
  subtractDaysUtc,
} from "./wall-clock";

/** SAMS Berlin-local fields; parsed as UTC for parity with pre-dayjs-removal behavior. */
describe("wall-clock date helpers", () => {
  it("parses SAMS Berlin wall-clock strings using UTC components (Lambda TZ parity)", () => {
    expect(parseMatchWallClock("2026-08-27", "14:00").toISOString()).toBe(
      "2026-08-27T14:00:00.000Z",
    );
    expect(parseMatchWallClock("2026-08-27", "9:00").toISOString()).toBe(
      "2026-08-27T09:00:00.000Z",
    );
    expect(parseMatchWallClock("2026-08-27").toISOString()).toBe("2026-08-27T00:00:00.000Z");
    expect(parseMatchWallClock("2026-08-27", "14:00:30").toISOString()).toBe(
      "2026-08-27T14:00:30.000Z",
    );
  });

  it("returns invalid dates for malformed SAMS input without throwing", () => {
    for (const date of ["08-27-2026", "not-a-date"]) {
      const parsed = parseMatchWallClock(date, "14:00");
      expect(isInvalidDate(parsed)).toBe(true);
    }
    expect(isInvalidDate(parseMatchWallClock("2026-08-27", "25:00"))).toBe(true);
    expect(isInvalidDate(parseMatchWallClock("2026-08-27", "14:60"))).toBe(true);
  });

  it("throws RangeError from matchWallClockToIso on invalid input", () => {
    expect(() => matchWallClockToIso("08-27-2026", "14:00")).toThrow(RangeError);
    expect(() => matchWallClockToIso("08-27-2026", "14:00")).toThrow(/Invalid time value/);
  });

  it("converts match wall clock to ISO", () => {
    expect(matchWallClockToIso("2026-09-10", "18:00")).toBe("2026-09-10T18:00:00.000Z");
  });

  it("parses ISO instants without throwing on invalid values", () => {
    const instant = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(instant.toISOString()).toBe("2026-08-27T14:00:00.000Z");
    expect(isInvalidDate(parseIsoInstant("not-a-date"))).toBe(true);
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

  it("truncates fractional minute diffs toward zero", () => {
    const earlier = parseIsoInstant("2026-08-27T14:00:00.000Z");
    const later = new Date(earlier.getTime() + 30.5 * 60_000);
    expect(diffMinutes(later, earlier)).toBe(30);
    expect(diffMinutes(earlier, later)).toBe(-30);
    expect(Object.is(diffMinutes(earlier, earlier), -0)).toBe(false);
  });

  it("compares instants with isBefore and isAfter", () => {
    const earlier = parseIsoInstant("2026-08-27T12:00:00.000Z");
    const later = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(isBefore(earlier, later)).toBe(true);
    expect(isAfter(later, earlier)).toBe(true);
    expect(isBefore(later, earlier)).toBe(false);
    const invalid = parseMatchWallClock("not-valid", "00:00");
    expect(isBefore(invalid, earlier)).toBe(false);
    expect(isAfter(invalid, earlier)).toBe(false);
  });

  it("propagates NaN through diffMinutes for invalid instants", () => {
    const invalid = parseMatchWallClock("bad-date", "14:00");
    const now = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(Number.isNaN(diffMinutes(invalid, now))).toBe(true);
  });
});
