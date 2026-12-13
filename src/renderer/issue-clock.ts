// How an issue's time grows between updates from main, for the Time tab and the chat header.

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

/** The issue's time by `now`: an agent's work grows it up to now, the UAT timer's as uatGrowth says. */
export function issueMs(t: IssueTime, now: number, uat: UatRun | null): number {
  const growth = t.working ? Math.max(0, now - t.asOf) : t.growing ? uatGrowth(t, uat, now) : 0;
  return Math.max(0, t.trackedMs + t.adjustMs + growth);
}
