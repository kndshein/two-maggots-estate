// An issue's time, as the Time tab and the chat header show it.

import { useEffect, useState } from 'react';
import { ADJUST_STEPS, type IssueTime } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';

export function issueMs(t: IssueTime, now: number): number {
  return Math.max(0, t.trackedMs + t.adjustMs + (t.growing ? Math.max(0, now - t.asOf) : 0));
}

export function formatMs(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

/** The clock for showing open time: only an agent at work makes it grow between updates from main. */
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

export function IssueLink({ issue }: { issue: IssueTime['issue'] }) {
  return (
    <span>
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
  const timing = useAppState((s) => s.uat?.issue.id === time.issue.id);
  const uatMs = time.uatMs + (timing ? Math.max(0, now - time.asOf) : 0);
  const notes = [
    uatMs >= 60_000 && `${formatMs(uatMs)} UAT`,
    time.awayMs >= 60_000 && `${formatMs(time.awayMs)} away`,
    time.adjustMs !== 0 && `${time.adjustMs > 0 ? '+' : '−'}${formatMs(Math.abs(time.adjustMs))} by hand`,
  ].filter(Boolean);

  return (
    <>
      <p className="time-total">
        {formatMs(issueMs(time, now))}
        {notes.length > 0 && <span className="muted"> (incl. {notes.join(', ')})</span>}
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
        The majordomo marks the issue done in Linear and logs this time, one Harvest entry per day worked.
        Work on it after that is logged separately.
      </p>
    </>
  );
}
