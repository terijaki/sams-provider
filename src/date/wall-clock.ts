/**
 * Date helpers for SAMS match scheduling and refresh timing.
 *
 * SAMS `date` / `time` values are German local wall clock (Europe/Berlin) with no time-zone offset.
 * `parseBerlinMatchWallClock` / `berlinMatchWallClockToIso` convert those components to a UTC instant
 * using `Intl` (`Europe/Berlin`), independent of the host time zone.
 *
 * DST edge cases (documented in tests):
 * - Spring-forward gap (e.g. 2026-03-29 02:30 local): pinned to the post-transition interpretation (03:30 CEST).
 * - Fall-back overlap (e.g. 2026-10-25 02:30 local): pinned to the second occurrence (CET).
 *
 * `parseBerlinMatchWallClock` returns an invalid `Date` for bad input (never throws).
 * `berlinMatchWallClockToIso` throws `RangeError` on invalid input.
 */

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DOT_DATE_PATTERN = /^(\d{2})\.(\d{2})\.(\d{4})$/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

const BERLIN_TIME_ZONE = "Europe/Berlin";

const berlinZonedPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: BERLIN_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const INVALID_DATE = new Date(Number.NaN);

export function isoTimestampNow(): string {
  return new Date().toISOString();
}

function invalidDate(): Date {
  return new Date(INVALID_DATE.getTime());
}

export function isInvalidDate(date: Date): boolean {
  return Number.isNaN(date.getTime());
}

type WallClockParts = {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
};

function parseWallClockParts(
  date: string,
  time: string,
): WallClockParts | null {
  let year: number;
  let month: number;
  let day: number;

  const isoDateMatch = ISO_DATE_PATTERN.exec(date);
  if (isoDateMatch) {
    year = Number(isoDateMatch[1]);
    month = Number(isoDateMatch[2]);
    day = Number(isoDateMatch[3]);
  } else {
    const dotDateMatch = DOT_DATE_PATTERN.exec(date);
    if (!dotDateMatch) {
      return null;
    }
    day = Number(dotDateMatch[1]);
    month = Number(dotDateMatch[2]);
    year = Number(dotDateMatch[3]);
  }

  const timeMatch = TIME_PATTERN.exec(time);
  if (!timeMatch) {
    return null;
  }
  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  const seconds = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
  if (
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }

  return { year, month, day, hours, minutes, seconds };
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const utcMs = Date.UTC(year, month - 1, day);
  const probe = new Date(utcMs);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Berlin local offset for a UTC instant: `Date.UTC(Berlin Y-M-D h:m:s) - utcMs`. */
function berlinOffsetMs(utcMs: number): number {
  const parts = berlinZonedPartsFormatter.formatToParts(new Date(utcMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  const berlinAsUtc = Date.UTC(
    read("year"),
    read("month") - 1,
    read("day"),
    read("hour"),
    read("minute"),
    read("second"),
  );
  return berlinAsUtc - utcMs;
}

/** Interpret Y-M-D h:m:s as Europe/Berlin wall clock and return the UTC epoch ms. */
function berlinWallClockToUtcMs(parts: WallClockParts): number {
  const naive = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hours,
    parts.minutes,
    parts.seconds,
    0,
  );
  let guess = naive - berlinOffsetMs(naive);
  guess = naive - berlinOffsetMs(guess);
  return guess;
}

export function parseBerlinMatchWallClock(date: string, time = "00:00"): Date {
  const parts = parseWallClockParts(date, time);
  if (!parts) {
    return invalidDate();
  }
  const utcMs = berlinWallClockToUtcMs(parts);
  const parsed = new Date(utcMs);
  return Number.isNaN(parsed.getTime()) ? invalidDate() : parsed;
}

export function berlinMatchWallClockToIso(date: string, time: string): string {
  const parsed = parseBerlinMatchWallClock(date, time);
  if (isInvalidDate(parsed)) {
    throw new RangeError("Invalid time value");
  }
  return parsed.toISOString();
}

export function parseIsoInstant(iso: string): Date {
  return new Date(iso);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

export function addDaysUtc(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

export function subtractDaysUtc(date: Date, days: number): Date {
  return addDaysUtc(date, -days);
}

/** Minute difference `later - earlier`, truncated toward zero (dayjs `diff` parity). */
export function diffMinutes(later: Date, earlier: Date): number {
  const minutes = (later.getTime() - earlier.getTime()) / 60_000;
  if (Number.isNaN(minutes)) {
    return Number.NaN;
  }
  if (minutes === 0) {
    return 0;
  }
  return Math.trunc(minutes);
}

export function isBefore(a: Date, b: Date): boolean {
  return a.getTime() < b.getTime();
}

export function isAfter(a: Date, b: Date): boolean {
  return a.getTime() > b.getTime();
}
