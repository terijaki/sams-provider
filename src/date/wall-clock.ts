/**
 * Date helpers for SAMS match scheduling and refresh timing.
 *
 * SAMS `date` / `time` values are German local wall clock (Europe/Berlin) with no time-zone offset.
 * We still combine them and store instants using `Date.UTC` (Z-suffixed ISO), which matches prior
 * dayjs behavior on Lambdas where `TZ=UTC` — not a real Berlin conversion (follow-up PR).
 *
 * `parseMatchWallClock` returns an invalid `Date` for bad input (never throws), matching dayjs
 * comparisons and diffs. `matchWallClockToIso` throws `RangeError` on invalid input, matching
 * dayjs `toISOString()` during `buildMatchBlocks`.
 */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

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

export function parseMatchWallClock(date: string, time = "00:00"): Date {
  const dateMatch = DATE_PATTERN.exec(date);
  if (!dateMatch) {
    return invalidDate();
  }
  const timeMatch = TIME_PATTERN.exec(time);
  if (!timeMatch) {
    return invalidDate();
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  const seconds = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
    return invalidDate();
  }
  const parsed = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds, 0));
  return Number.isNaN(parsed.getTime()) ? invalidDate() : parsed;
}

export function matchWallClockToIso(date: string, time: string): string {
  const parsed = parseMatchWallClock(date, time);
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
