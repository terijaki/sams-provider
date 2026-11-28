/**
 * Date helpers for SAMS match scheduling and refresh timing.
 *
 * SAMS exposes match `date` (`YYYY-MM-DD`) and `time` (`HH:mm`) without a time zone.
 * Historically we used dayjs, which treated `YYYY-MM-DDTHH:mm:00` as **local** wall time.
 * Lambdas run with `TZ=UTC`, so production behavior matches **UTC wall-clock** parsing.
 *
 * These helpers parse and combine date/time as UTC explicitly so tests and Lambdas agree
 * regardless of the host OS time zone.
 */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^(\d{2}):(\d{2})$/;

export function isoTimestampNow(): string {
  return new Date().toISOString();
}

export function parseMatchWallClock(date: string, time = "00:00"): Date {
  const dateMatch = DATE_PATTERN.exec(date);
  if (!dateMatch) {
    throw new Error(`Invalid match date: ${date}`);
  }
  const timeMatch = TIME_PATTERN.exec(time);
  if (!timeMatch) {
    throw new Error(`Invalid match time: ${time}`);
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  return new Date(Date.UTC(year, month - 1, day, hours, minutes, 0, 0));
}

export function matchWallClockToIso(date: string, time: string): string {
  return parseMatchWallClock(date, time).toISOString();
}

export function parseIsoInstant(iso: string): Date {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${iso}`);
  }
  return parsed;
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

export function diffMinutes(later: Date, earlier: Date): number {
  return Math.floor((later.getTime() - earlier.getTime()) / 60_000);
}

export function isBefore(a: Date, b: Date): boolean {
  return a.getTime() < b.getTime();
}

export function isAfter(a: Date, b: Date): boolean {
  return a.getTime() > b.getTime();
}
