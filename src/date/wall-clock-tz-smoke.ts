/**
 * Entry point for host-TZ smoke checks (spawned with TZ=UTC / TZ=America/New_York).
 */
import { parseBerlinMatchWallClock } from "./wall-clock";

const expected = "2026-03-15T18:30:00.000Z";
const actual = parseBerlinMatchWallClock("2026-03-15", "19:30").toISOString();
if (actual !== expected) {
  console.error(
    `expected ${expected}, got ${actual} (TZ=${process.env.TZ ?? "(unset)"})`,
  );
  process.exit(1);
}
