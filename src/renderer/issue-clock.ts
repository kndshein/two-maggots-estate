// How an issue's time grows between updates from main, and how time is written, for the Time tab and the chat header.

import { uatEnd, type IssueTime, type UatRun } from '../shared/models';

/**
 * How the UAT timer's time on the issue has changed since what main sent (asOf)
 * by `now`. Main's time already holds the timer's run up to uatEnd at asOf, so
 * this is the difference in uatEnd: negative once the app turns out to have hung
 * (uatEnd falls back to when it was last seen), so it shows no time that won't
 * be kept.
 */
export function uatGrowth(t: IssueTime, uat: UatRun | null, now: number): number {
  return uat?.issue.id === t.issue.id ? uatEnd(uat, now) - uatEnd(uat, t.asOf) : 0;
}

/**
 * The issue's two kinds of time by `now`: the person's own (hands-on), which the
 * UAT timer grows as uatGrowth says, and desk time, which agents' work grows at
 * `share` (main's rate as of `asOf`, sent again each minute agents work).
 */
export function issueParts(
  t: IssueTime,
  now: number,
  uat: UatRun | null,
): { handsOnMs: number; deskMs: number } {
  return {
    handsOnMs: Math.max(0, t.handsOnMs + (t.growing ? uatGrowth(t, uat, now) : 0)),
    deskMs: t.deskMs + Math.max(0, now - t.asOf) * t.share,
  };
}

/** The issue's time by `now`: what it would log as of main's update, and how both kinds grew since. */
export function issueMs(t: IssueTime, now: number, uat: UatRun | null): number {
  const { handsOnMs, deskMs } = issueParts(t, now, uat);
  return t.totalMs + handsOnMs - t.handsOnMs + deskMs - t.deskMs;
}

/** Whole minutes, as "1h 05m" or "5m"; below 0, "−1h 15m" (desk rework can take an issue there). */
export function formatMs(ms: number): string {
  const minutes = Math.floor(Math.abs(ms) / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${ms <= -60_000 ? '−' : ''}${h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`}`;
}
