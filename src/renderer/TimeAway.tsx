// "Count the time away?" (ME-152): the bar above the status bar shows the
// latest time away, and the Time page lists them all, with the same controls.

import { useState } from 'react';
import type { AwayOffer, TimeAway } from '../shared/models';
import { midnight } from '../shared/days';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { IssueLink, formatMs } from './issue-time';
import { useView } from './store/view';
import { resetClock } from './usage-format';

/** The day of `at` in words, or nothing for today. */
function dayWords(at: number, now: number): string {
  if (at >= midnight(now)) return '';
  if (at >= midnight(now, -1)) return ' yesterday';
  return ` on ${new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

/** "from 9:42am to 10:32am yesterday": the day once when both ends share it. */
export function awayWhen(start: number, end: number, now: number): string {
  const [ds, de] = [dayWords(start, now), dayWords(end, now)];
  return ds === de
    ? `from ${resetClock(start)} to ${resetClock(end)}${de}`
    : `from ${resetClock(start)}${ds} to ${resetClock(end)}${de}`;
}

function OfferRow({
  away,
  offer,
  busy,
  run,
}: {
  away: TimeAway;
  offer: AwayOffer;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => void;
}) {
  const count = (minutes?: number) =>
    run(() => estate.invoke('time.countAway', { awayId: away.id, issueId: offer.issue.id, minutes }));
  const canCount = offer.maxMs >= 60_000;
  return (
    <div className="away-offer">
      <IssueLink issue={offer.issue} />
      <div className="away-offer-btns">
        {offer.all && (
          <button className="btn small primary" disabled={busy} onClick={() => count()}>
            Count {formatMs(offer.maxMs)}
          </button>
        )}
        {canCount &&
          offer.minutes.map((m) => (
            <button key={m} className="btn small" disabled={busy} onClick={() => count(m)}>
              {m}m
            </button>
          ))}
        {canCount && !offer.all && offer.minutes.length === 0 && (
          <span className="muted">None of it can count here without counting more than you were away.</span>
        )}
        {offer.countedMs > 0 && (
          <span className="muted">
            {formatMs(offer.countedMs)} counted ·{' '}
            <button
              className="link"
              disabled={busy}
              onClick={() =>
                run(() => estate.invoke('time.uncountAway', { awayId: away.id, issueId: offer.issue.id }))
              }
            >
              Undo
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** One time away: how long, and what to count it on. */
export function AwayPrompt({ away }: { away: TimeAway }) {
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void attempt(fn).finally(() => setBusy(false));
  };
  const [now] = useState(() => Date.now());
  const shown = away.offers.filter((o) => o.suggested || o.countedMs > 0 || picked.includes(o.issue.id));
  const others = away.offers.filter((o) => !shown.includes(o));
  const counted = away.endAt - away.startAt - away.leftMs >= 60_000;

  return (
    <div className="away-prompt">
      <p className="away-head">
        <strong>
          You were away {formatMs(away.endAt - away.startAt)} ({awayWhen(away.startAt, away.endAt, now)}).
        </strong>{' '}
        {counted ? `${formatMs(away.leftMs)} of it isn't counted yet. ` : ''}
        Count it on an issue? Part of it counts from when you left.
      </p>
      {shown.map((o) => (
        <OfferRow key={o.issue.id} away={away} offer={o} busy={busy} run={run} />
      ))}
      <div className="away-foot">
        {others.length > 0 && (
          <select
            className="away-pick"
            aria-label="Count on another issue"
            value=""
            disabled={busy}
            onChange={(e) => e.target.value && setPicked((p) => [...p, e.target.value])}
          >
            <option value="">{shown.length ? 'Another issue…' : 'Pick an issue…'}</option>
            {others.map((o) => (
              <option key={o.issue.id} value={o.issue.id}>
                {o.issue.id} {o.issue.title}
              </option>
            ))}
          </select>
        )}
        <button
          className="btn small"
          disabled={busy}
          onClick={() => run(() => estate.invoke('time.dismissAway', { awayId: away.id }))}
        >
          {counted ? "The rest wasn't work" : "Wasn't work"}
        </button>
      </div>
    </div>
  );
}

/** Above the status bar, on every page: the latest time away still asked about. */
export function AwayBar() {
  const away = useAppState((s) => s.away);
  const onTime = useView((s) => s.panel === 'time');
  const show = useView((s) => s.show);
  const latest = away.at(-1);
  // The Time page lists them all.
  if (!latest || onTime) return null;
  return (
    <section className="away-bar" aria-label="Time away">
      <AwayPrompt key={latest.id} away={latest} />
      {away.length > 1 && (
        <button className="link away-more" onClick={() => show('time')}>
          {away.length - 1} more on the Time page
        </button>
      )}
    </section>
  );
}
