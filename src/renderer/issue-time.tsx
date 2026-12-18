// An issue's time, as the Time tab and the chat header show it.

import { useEffect, useState } from 'react';
import { ADJUST_STEPS, type IssueTime } from '../shared/models';
import { midnight } from '../shared/days';
import { clientCode } from '../shared/linear';
import { formatMs, issueMs, issueParts, uatGrowth } from './issue-clock';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';

/** The clock for showing open time: it ticks while something grows it between updates from main (an agent at work, the UAT timer). */
export function useTimeNow(issues: IssueTime[]): number {
  const [now, setNow] = useState(() => Date.now());
  const growing = issues.some((t) => t.growing);
  useEffect(() => {
    if (!growing) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [growing]);
  return now;
}

/** The day of `at` in words, or nothing for today. */
export function dayWords(at: number, now: number): string {
  if (at >= midnight(now)) return '';
  if (at >= midnight(now, -1)) return ' yesterday';
  return ` on ${new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

/**
 * The client's code from the issue's Linear project ("MB" of "MB: 2026-Q4"),
 * where it says more than the issue's ID: not when it's the team's prefix.
 */
export function ClientCode({ project, issueId }: { project: string | null | undefined; issueId: string }) {
  const code = clientCode(project ?? null, issueId);
  return code ? <span className="client-code">{code}</span> : null;
}

/** An issue's ID, linked, and its title; with its client's code when its project is given. */
export function IssueLink({ issue, project }: { issue: IssueTime['issue']; project?: string | null }) {
  return (
    <span>
      <ClientCode project={project} issueId={issue.id} />
      <a href={issue.url} target="_blank" rel="noreferrer">
        {issue.id}
      </a>{' '}
      {issue.title}
    </span>
  );
}

/** An open issue's time, the manual buttons, and Done. */
export function TimeControls({ time, now }: { time: IssueTime; now: number }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await attempt(fn);
    setBusy(false);
  };
  const adjust = (minutes: number) =>
    run(() => estate.invoke('time.adjust', { issueId: time.issue.id, minutes }));
  const done = () => run(() => estate.invoke('time.done', { issueId: time.issue.id }));
  const uat = useAppState((s) => s.uat);
  const uatMs = Math.max(0, time.uatMs + uatGrowth(time, uat, now));
  const { handsOnMs, deskMs } = issueParts(time, now, uat);
  const notes = [
    uatMs >= 60_000 && `${formatMs(uatMs)} UAT`,
    time.awayMs >= 60_000 && `${formatMs(time.awayMs)} away`,
    time.adjustMs !== 0 && `${time.adjustMs > 0 ? '+' : '−'}${formatMs(Math.abs(time.adjustMs))} by hand`,
  ].filter(Boolean);

  return (
    <>
      <p className="time-total">
        {formatMs(issueMs(time, now, uat))}
        {notes.length > 0 && <span className="muted"> (incl. {notes.join(', ')})</span>}
      </p>
      <p className="time-parts muted">
        Yours: {formatMs(handsOnMs)} · Agents while you were at your desk: {formatMs(deskMs)}
      </p>
      <p className="muted">
        The app asks about time you spend away from it. These are for anything else: add time it couldn&apos;t
        see (a call before you opened it, say), or take off time it shouldn&apos;t have counted.
      </p>
      <div className="time-adjust">
        {[...ADJUST_STEPS].reverse().map((m) => (
          <button key={-m} className="btn small" disabled={busy} onClick={() => void adjust(-m)}>
            −{m}m
          </button>
        ))}
        {ADJUST_STEPS.map((m) => (
          <button key={m} className="btn small" disabled={busy} onClick={() => void adjust(m)}>
            +{m}m
          </button>
        ))}
      </div>
      <button className="btn primary" disabled={busy} onClick={() => void done()}>
        Done: log to Harvest
      </button>
      <p className="muted">
        The majordomo marks the issue done in Linear and logs this time as one Harvest entry, dated today (one
        per month, if it ran over a month&apos;s end). Work on it after that is added to that entry, or logged
        as a new one if it&apos;s been invoiced.
      </p>
    </>
  );
}
