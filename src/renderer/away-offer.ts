// How a time-away offer's buttons read (ME-152), kept apart from TimeAway.tsx so it can be tested.

/**
 * Past this, "Count all" is a plain button like the steps: a misclick on a
 * main button would count hours (up to AWAY_MAX_MS) at once.
 */
export const COUNT_ALL_PLAIN_OVER_MS = 60 * 60_000;

/**
 * Whether "Count all" is the main button: only while all of it is an hour or
 * less, to the minute, as its label (formatMs) shows it.
 */
export function countAllPrimary(maxMs: number): boolean {
  return Math.floor(maxMs / 60_000) * 60_000 <= COUNT_ALL_PLAIN_OVER_MS;
}

/** A step's label: minutes under an hour ("30m"), hours from there ("1h", "4h"; AWAY_STEPS has whole ones only). */
export function stepLabel(minutes: number): string {
  return minutes < 60 ? `${minutes}m` : `${minutes / 60}h`;
}
