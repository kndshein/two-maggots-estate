import { useEffect, useState } from 'react';
import type { TimeHistory } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { IssueLink, TimeControls, useTimeNow } from './issue-time';
import { TokenUse } from './TokenUse';
import { AwayPrompt } from './TimeAway';

const hours = (h: number) => `${h.toFixed(2)} h`;

/** The Time tab: today so far, issues with time still open, and what's been handed over to log. */
export function TimeView() {
  const issues = useAppState((s) => s.issueTimes);
  const away = useAppState((s) => s.away);
  const now = useTimeNow(issues);
  const [history, setHistory] = useState<TimeHistory | null>(null);
  // Open time changes as work goes on, and an issue done adds an entry: both show here.
  useEffect(() => {
    let current = true;
    void attempt(() => estate.invoke('time.history', {})).then((h) => h && current && setHistory(h));
    return () => {
      current = false;
    };
  }, [issues]);

  return (
    <section className="time-view">
      <header className="time-view-head">
        <h2>Time</h2>
        {history && (
          <span className="time-today">
            Today so far: <strong>{hours(history.today.hours)}</strong>
          </span>
        )}
      </header>

      {away.length > 0 && (
        <>
          <h3>Time away</h3>
          <div className="away-list">
            {[...away].reverse().map((a) => (
              <AwayPrompt key={a.id} away={a} />
            ))}
          </div>
        </>
      )}

      <h3>Open issues</h3>
      {issues.length === 0 ? (
        <p className="muted">No issue has time waiting to be logged.</p>
      ) : (
        <div className="time-cards">
          {issues.map((t) => (
            <div key={t.issue.id} className="time-card">
              <div className="time-card-head">
                <IssueLink issue={t.issue} />
                {t.working && <span className="time-live">● an agent is on it</span>}
                {t.growing && !t.working && <span className="time-live">● timing UAT</span>}
                {t.waiting && !t.growing && <span className="muted">waiting on you</span>}
              </div>
              <TimeControls time={t} now={Math.max(now, t.asOf)} />
            </div>
          ))}
        </div>
      )}

      <h3>Logged</h3>
      {!history?.entries.length ? (
        <p className="muted">Nothing yet. When an issue is done, its time shows here, one line per day.</p>
      ) : (
        <table className="time-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Issue</th>
              <th>Hours</th>
              <th>Handed to the majordomo</th>
            </tr>
          </thead>
          <tbody>
            {history.entries.flatMap((e) =>
              (e.days.length ? e.days : [{ date: '', hours: 0 }]).map((d, i) => (
                <tr key={`${e.id}-${i}`}>
                  <td>{d.date || '—'}</td>
                  <td>
                    <IssueLink issue={e.issue} />
                  </td>
                  <td className="num">{d.date ? hours(d.hours) : 'nothing to log'}</td>
                  <td>{e.sentAt ? new Date(e.sentAt).toLocaleString() : 'Not yet: on the next start'}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}
      <p className="muted">
        This is what the app handed the majordomo to log. Harvest itself has the final say: check it there if
        a line looks off.
      </p>

      <TokenUse />
    </section>
  );
}
