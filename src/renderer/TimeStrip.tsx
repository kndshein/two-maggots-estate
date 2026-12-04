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

export function TimeStrip() {
  const issues = useAppState((s) => s.issueTimes);
  const [open, setOpen] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const growing = issues.some((t) => t.growing);
  // Only an agent at work makes the time grow between updates from main.
  useEffect(() => {
    if (!growing) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [growing]);

  // Gone from the list (done) closes it, so rework later doesn't pop it open again.
  const shown = issues.find((t) => t.issue.id === open);
  if (open && !shown) setOpen(null);
  return (
    <span className="time-strip">
      {issues.map((t) => (
        <button
          key={t.issue.id}
          className={`link time-chip${t.growing ? ' time-growing' : ''}`}
          title={`${t.issue.title}\nTime kept for this issue. Click to adjust it or mark it done.`}
          aria-expanded={open === t.issue.id}
          onClick={() => setOpen(open === t.issue.id ? null : t.issue.id)}
        >
          {t.issue.id} {formatMs(issueMs(t, Math.max(now, t.asOf)))}
        </button>
      ))}
      {shown && <TimePanel time={shown} now={Math.max(now, shown.asOf)} onClose={() => setOpen(null)} />}
    </span>
  );
}

function TimePanel({ time, now, onClose }: { time: IssueTime; now: number; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await attempt(fn);
    setBusy(false);
  };
  const adjust = (minutes: number) =>
    run(() => estate.invoke('time.adjust', { issueId: time.issue.id, minutes }));
  const done = () =>
    run(async () => {
      await estate.invoke('time.done', { issueId: time.issue.id });
      onClose();
    });

  return (
    <div className="time-panel" role="dialog" aria-label={`Time for ${time.issue.id}`}>
      <div className="time-panel-head">
        <a href={time.issue.url} target="_blank" rel="noreferrer">
          {time.issue.id}
        </a>{' '}
        {time.issue.title}
        <button className="icon" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="time-total">
        {formatMs(issueMs(time, now))}
        {time.adjustMs !== 0 && (
          <span className="muted">
            {' '}
            (incl. {time.adjustMs > 0 ? '+' : '−'}
            {formatMs(Math.abs(time.adjustMs))} by hand)
          </span>
        )}
      </p>
      <p className="muted">
        For manual changes only: add time the app couldn&apos;t see (a call, work outside the app), or take
        off time it shouldn&apos;t have counted.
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
        The majordomo sets the issue to Done in Linear and logs this time, one Harvest entry per day worked.
        Work on it after that is logged separately.
      </p>
    </div>
  );
}
