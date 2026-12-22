import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import {
  addDaysUtc,
  addMinutes,
  berlinMatchWallClockToIso,
  diffMinutes,
  isAfter,
  isBefore,
  isInvalidDate,
  parseBerlinMatchWallClock,
  parseIsoInstant,
  subtractDaysUtc,
} from "./wall-clock";

const TZ_SMOKE_SCRIPT = fileURLToPath(
  new URL("./wall-clock-tz-smoke.ts", import.meta.url),
);

describe("Europe/Berlin match wall-clock", () => {
  it.each([
    ["2026-03-15", "19:30", "2026-03-15T18:30:00.000Z"],
    ["2026-03-29", "01:59", "2026-03-29T00:59:00.000Z"],
    ["2026-03-29", "03:00", "2026-03-29T01:00:00.000Z"],
    ["2026-03-29", "11:00", "2026-03-29T09:00:00.000Z"],
    ["2026-10-25", "03:00", "2026-10-25T02:00:00.000Z"],
    ["2026-10-25", "11:00", "2026-10-25T10:00:00.000Z"],
    ["2026-12-06", "11:00", "2026-12-06T10:00:00.000Z"],
  ])("maps Berlin local %s %s to %s", (date, time, iso) => {
    expect(parseBerlinMatchWallClock(date, time).toISOString()).toBe(iso);
    expect(berlinMatchWallClockToIso(date, time)).toBe(iso);
  });

  it("pins nonexistent spring-forward gap time to post-transition CEST (2026-03-29 02:30 -> 01:30Z)", () => {
    expect(parseBerlinMatchWallClock("2026-03-29", "02:30").toISOString()).toBe(
      "2026-03-29T01:30:00.000Z",
    );
  });

  it("pins ambiguous fall-back overlap to second occurrence CET (2026-10-25 02:30 -> 01:30Z)", () => {
    expect(parseBerlinMatchWallClock("2026-10-25", "02:30").toISOString()).toBe(
      "2026-10-25T01:30:00.000Z",
    );
  });

  it("accepts dot-separated SAMS dates (dd.MM.yyyy)", () => {
    expect(parseBerlinMatchWallClock("15.03.2026", "19:30").toISOString()).toBe(
      "2026-03-15T18:30:00.000Z",
    );
  });

  it("parses optional seconds and single-digit hours", () => {
    expect(parseBerlinMatchWallClock("2026-08-27", "9:00").toISOString()).toBe(
      "2026-08-27T07:00:00.000Z",
    );
    expect(
      parseBerlinMatchWallClock("2026-08-27", "14:00:30").toISOString(),
    ).toBe("2026-08-27T12:00:30.000Z");
    expect(parseBerlinMatchWallClock("2026-08-27").toISOString()).toBe(
      "2026-08-26T22:00:00.000Z",
    );
  });

  it("returns invalid dates for malformed SAMS input without throwing", () => {
    for (const date of ["08-27-2026", "not-a-date"]) {
      const parsed = parseBerlinMatchWallClock(date, "14:00");
      expect(isInvalidDate(parsed)).toBe(true);
    }
    expect(
      isInvalidDate(parseBerlinMatchWallClock("2026-08-27", "25:00")),
    ).toBe(true);
    expect(
      isInvalidDate(parseBerlinMatchWallClock("2026-08-27", "14:60")),
    ).toBe(true);
  });

  it.each([
    ["2026-02-29", "12:00"],
    ["2026-13-01", "12:00"],
    ["2026-01-32", "12:00"],
    ["31.02.2026", "12:00"],
    ["32.01.2026", "12:00"],
    ["00.00.2026", "12:00"],
  ])("rejects impossible calendar date %s", (date, time) => {
    expect(isInvalidDate(parseBerlinMatchWallClock(date, time))).toBe(true);
    expect(() => berlinMatchWallClockToIso(date, time)).toThrow(RangeError);
  });

  it("throws RangeError from berlinMatchWallClockToIso on invalid input", () => {
    expect(() => berlinMatchWallClockToIso("08-27-2026", "14:00")).toThrow(
      RangeError,
    );
    expect(() => berlinMatchWallClockToIso("08-27-2026", "14:00")).toThrow(
      /Invalid time value/,
    );
  });

  it("parses ISO instants without throwing on invalid values", () => {
    const instant = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(instant.toISOString()).toBe("2026-08-27T14:00:00.000Z");
    expect(isInvalidDate(parseIsoInstant("not-a-date"))).toBe(true);
  });

  it("adds and subtracts whole UTC days across month boundaries", () => {
    const anchor = parseIsoInstant("2026-01-31T12:00:00.000Z");
    expect(addDaysUtc(anchor, 1).toISOString()).toBe(
      "2026-02-01T12:00:00.000Z",
    );
    expect(subtractDaysUtc(anchor, 31).toISOString()).toBe(
      "2025-12-31T12:00:00.000Z",
    );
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
    const invalid = parseBerlinMatchWallClock("not-valid", "00:00");
    expect(isBefore(invalid, earlier)).toBe(false);
    expect(isAfter(invalid, earlier)).toBe(false);
  });

  it("propagates NaN through diffMinutes for invalid instants", () => {
    const invalid = parseBerlinMatchWallClock("bad-date", "14:00");
    const now = parseIsoInstant("2026-08-27T14:00:00.000Z");
    expect(Number.isNaN(diffMinutes(invalid, now))).toBe(true);
  });

  it.each(["UTC", "America/New_York"] as const)(
    "is independent of host TZ when TZ=%s",
    (hostTz) => {
      const bunExecutable = process.versions.bun ? process.execPath : "bun";
      const result = spawnSync(bunExecutable, [TZ_SMOKE_SCRIPT], {
        env: { ...process.env, TZ: hostTz },
        encoding: "utf8",
      });
      expect(
        result.status,
        result.stderr ? `stderr: ${result.stderr}` : `status ${result.status}`,
      ).toBe(0);
    },
  );
});
