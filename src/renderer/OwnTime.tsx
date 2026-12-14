// The person's time in the app that's on no issue (ME-186), on the Time page:
// Business Operations per client, and messages whose subject isn't known yet,
// each with a picker to say what it was for.

import { useEffect, useId, useState } from 'react';
import type { IssueRef, OwnTime } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { formatMs } from './issue-time';

/** Whose Business Operations it is, in words. */
export const clientName = (client: string | null) => client ?? 'your own';

/** Shorter isn't shown: it would read "0m". */
const SHOWN_MS = 60_000;

type Target = { issueId: string } | { client: string | null };

/** One unplaced message, and what to count its time on. */
function UnplacedMessage({
  message,
  issues,
  clients,
}: {
  message: OwnTime['unplaced'][number];
  issues: IssueRef[];
  clients: string[];
}) {
  const [busy, setBusy] = useState(false);
  /** The client being typed, once they chose to; null until then. */
  const [typing, setTyping] = useState<string | null>(null);
  const known = useId();
  const place = (to: Target) => {
    setBusy(true);
    void attempt(() => estate.invoke('time.place', { messageId: message.messageId, to })).finally(() =>
      setBusy(false),
    );
  };
  const pick = (value: string) => {
    if (value === 'other') setTyping('');
    else if (value === 'own') place({ client: null });
    else if (value.startsWith('issue:')) place({ issueId: value.slice('issue:'.length) });
    else if (value.startsWith('client:')) place({ client: value.slice('client:'.length) });
  };
  return (
    <li className="unplaced">
      <p className="unplaced-text">{message.text || 'A message that is no longer kept'}</p>
      <div className="unplaced-foot">
        <span className="muted">
          {formatMs(message.ms)} ·{' '}
          {new Date(message.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
        </span>
        {typing === null ? (
          <select
            className="away-pick"
            aria-label="What was it about?"
            value=""
            disabled={busy}
            onChange={(e) => pick(e.target.value)}
          >
            <option value="">What was it about?</option>
            <optgroup label="Business Operations">
              <option value="own">No client (your own)</option>
              {clients.map((c) => (
                <option key={c} value={`client:${c}`}>
                  {c}
                </option>
              ))}
              <option value="other">Another client…</option>
            </optgroup>
            {issues.length > 0 && (
              <optgroup label="Issues">
                {issues.map((i) => (
                  <option key={i.id} value={`issue:${i.id}`}>
                    {i.id} {i.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        ) : (
          <form
            className="unplaced-client"
            onSubmit={(e) => {
              e.preventDefault();
              if (typing.trim()) place({ client: typing.trim() });
            }}
          >
            <input
              aria-label="Client"
              placeholder="Client, as Linear names it"
              list={known}
              maxLength={200}
              value={typing}
              disabled={busy}
              autoFocus
              onChange={(e) => setTyping(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setTyping(null)}
            />
            <datalist id={known}>
              {clients.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <button className="btn small primary" disabled={busy || !typing.trim()}>
              Count it there
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setTyping(null)}>
              Cancel
            </button>
          </form>
        )}
      </div>
    </li>
  );
}

export function OwnTimeSection({ own, clients }: { own: OwnTime; clients: string[] }) {
  const open = useAppState((s) => s.issueTimes);
  const [issues, setIssues] = useState<IssueRef[]>([]);
  const asking = own.unplaced.length > 0;
  useEffect(() => {
    if (!asking) return;
    let current = true;
    void attempt(() => estate.invoke('time.issues', {})).then((l) => l && current && setIssues(l));
    return () => {
      current = false;
    };
  }, [asking, open]);
  const business = own.business.filter((b) => b.ms >= SHOWN_MS);

  return (
    <>
      <h3>Business Operations</h3>
      {business.length === 0 ? (
        <p className="muted">No time on this page, in Settings or about a client waits to be logged.</p>
      ) : (
        <ul className="own-time">
          {business.map((b) => (
            <li key={b.client ?? ''}>
              <strong>{formatMs(b.ms)}</strong> {clientName(b.client)}
            </li>
          ))}
        </ul>
      )}
      <p className="muted">
        Your time on no issue. The majordomo gets it to log once a day, when you start the next one.
        {own.heldMs >= SHOWN_MS &&
          ` Another ${formatMs(own.heldMs)} counts on whatever you respond to next, or once the majordomo says what your message was about.`}
      </p>
      {asking && (
        <>
          <h3>Unplaced messages</h3>
          <p className="muted">
            The app couldn&apos;t tell what these were about, so their time isn&apos;t counted on anything
            yet.
          </p>
          <ul className="unplaced-list">
            {own.unplaced.map((m) => (
              <UnplacedMessage key={m.messageId} message={m} issues={issues} clients={clients} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
