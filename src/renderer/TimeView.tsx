import { useEffect, useState } from 'react';
import type { TimeHistory } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { IssueLink, TimeControls, useTimeNow } from './issue-time';
import { TokenUse } from './TokenUse';
import { AwayPrompt } from './TimeAway';
import { OwnTimeSection, clientName } from './OwnTime';

const hours = (h: number) => `${h.toFixed(2)} h`;

/** What was handed over to log, newest first: a line per issue (per month), and per client for Business Operations. */
function loggedLines(history: TimeHistory) {
  const issues = history.entries.map((e) => ({
    ...e,
    at: e.completedAt,
    held: e.held,
    lines: (e.days.length ? e.days : [{ date: '', hours: 0 }]).map((d) => ({
      ...d,
      what: <IssueLink issue={e.issue} />,
    })),
  }));
  const business = history.business.map((e) => ({
    ...e,
    at: e.createdAt,
    held: false,
    lines: e.days.map((d) => ({ ...d, what: <>Business Operations: {clientName(d.client)}</> })),
  }));
  return [...issues, ...business]
    .sort((a, b) => b.at - a.at)
    .flatMap((e) => e.lines.map((l, i) => ({ ...l, key: `${e.id}-${i}`, sentAt: e.sentAt, held: e.held })));
}

/** The Time tab: today so far, issues with time still open, and what's been handed over to log. */
export function TimeView() {
  const issues = useAppState((s) => s.issueTimes);
  const away = useAppState((s) => s.away);
  const own = useAppState((s) => s.own);
  const now = useTimeNow(issues);
  const [history, setHistory] = useState<TimeHistory | null>(null);
  // Open time changes as work goes on, and an issue done adds an entry: both show here.
  useEffect(() => {
    let current = true;
    void attempt(() => estate.invoke('time.history', {})).then((h) => h && current && setHistory(h));
    return () => {
      current = false;
    };
  }, [issues, own]);

  const logged = history ? loggedLines(history) : [];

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

      {own && <OwnTimeSection own={own} clients={history?.clients ?? []} />}

      <h3>Logged</h3>
      {!logged.length ? (
        <p className="muted">
          Nothing yet. When an issue is done, its time shows here, one line for it (one per month, if it ran
          over a month&apos;s end), as does your Business Operations time.
        </p>
      ) : (
        <table className="time-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>For</th>
              <th>Hours</th>
              <th>Handed to the majordomo</th>
            </tr>
          </thead>
          <tbody>
            {logged.map((l) => (
              <tr key={l.key}>
                <td>{l.date || '—'}</td>
                <td>{l.what}</td>
                <td className="num">{l.date ? hours(l.hours) : 'nothing to log'}</td>
                <td>
                  {l.sentAt
                    ? new Date(l.sentAt).toLocaleString()
                    : l.held
                      ? 'Not yet: at your next input'
                      : 'Not yet: on the next start'}
                </td>
              </tr>
            ))}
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
