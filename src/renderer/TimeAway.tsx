// "Count the time away?" (ME-152): the bar above the status bar shows the
// latest time away, and the Time page lists them all, with the same controls.

import { useEffect, useState } from 'react';
import { AWAY_MIN_MS, type AwayOffer, type TimeAway } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { IssueLink, dayWords, formatMs } from './issue-time';
import { IssuePicker, loggedWords } from './IssuePicker';
import { countAllPrimary, stepLabel } from './away-offer';
import { useView } from './store/view';
import { resetClock } from './usage-format';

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
  now,
}: {
  away: TimeAway;
  offer: AwayOffer;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => void;
  now: number;
}) {
  const count = (minutes?: number) =>
    run(() => estate.invoke('time.countAway', { awayId: away.id, issueId: offer.issue.id, minutes }));
  const canCount = offer.maxMs >= AWAY_MIN_MS;
  const note = offer.covered
    ? "An agent's time on it already covers this, so it can't count twice."
    : offer.loggedAt !== null && offer.countedMs === 0
      ? `Its time was ${loggedWords(offer.loggedAt, now)}: counting it is rework.`
      : null;
  return (
    <div className={offer.covered ? 'away-offer covered' : 'away-offer'}>
      <IssueLink issue={offer.issue} project={offer.project} />
      <div className="away-offer-btns">
        {note && <span className="muted">{note}</span>}
        {canCount && (
          <button
            className={countAllPrimary(offer.maxMs) ? 'btn small primary' : 'btn small'}
            disabled={busy}
            onClick={() => count()}
          >
            Count {formatMs(offer.maxMs)}
          </button>
        )}
        {canCount &&
          offer.minutes.map((m) => (
            <button key={m} className="btn small" disabled={busy} onClick={() => count(m)}>
              {stepLabel(m)}
            </button>
          ))}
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
  /** Issues the person's Linear lookup found that the time away doesn't offer, as main says it could count on them. */
  const [found, setFound] = useState<AwayOffer[]>([]);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void attempt(fn).finally(() => setBusy(false));
  };
  // For "yesterday": a prompt can stay up past midnight.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  // What they can take changes as the time away is counted: asked again each time it does.
  const foundIds = found.map((o) => o.issue.id).join(' ');
  useEffect(() => {
    if (!foundIds) return;
    let current = true;
    void Promise.all(
      foundIds
        .split(' ')
        .map((issueId) => estate.invoke('time.awayOffer', { awayId: away.id, issueId }).catch(() => null)),
    ).then((list) => current && setFound(list.filter((o): o is AwayOffer => o !== null)));
    return () => {
      current = false;
    };
  }, [away, foundIds]);
  const shown = [
    ...away.offers.filter((o) => o.suggested || o.countedMs > 0 || picked.includes(o.issue.id)),
    // Once counted on, it's one the time away offers.
    ...found.filter((f) => !away.offers.some((o) => o.issue.id === f.issue.id)),
  ];
  const others = away.offers.filter((o) => !shown.includes(o));
  const pickFound = (issueId: string) => {
    if (away.offers.some((o) => o.issue.id === issueId)) setPicked((p) => [...p, issueId]);
    else
      void attempt(() => estate.invoke('time.awayOffer', { awayId: away.id, issueId })).then(
        (o) => o && setFound((f) => [...f.filter((x) => x.issue.id !== issueId), o]),
      );
  };
  // Away longer than AWAY_MAX_MS, only that much of it, from when they left, can count.
  const capped = away.countEndAt < away.endAt;
  const cap = formatMs(away.countEndAt - away.startAt);
  const counted = away.countEndAt - away.startAt - away.leftMs >= AWAY_MIN_MS;
  const left = away.leftMs >= AWAY_MIN_MS;
  // leftMs is what an issue no agent worked on could take: maybe none the app knows.
  const noneKnown = shown.every((o) => o.covered) && others.every((o) => o.covered);
  const ask = noneKnown
    ? away.offers.length
      ? "Agents' time already covers it on every issue the app knows. Count it on another issue from Linear?"
      : 'Count it on an issue from Linear?'
    : capped
      ? `Up to ${cap} of it can count, from when you left${counted ? `, and ${formatMs(away.leftMs)} of that isn't counted yet` : ''}. Count it on an issue?`
      : `${counted ? `${formatMs(away.leftMs)} of it isn't counted yet. ` : ''}Count it on an issue? Part of it counts from when you left.`;

  return (
    <div className="away-prompt">
      <p className="away-head">
        <strong>
          You were away {formatMs(away.endAt - away.startAt)} ({awayWhen(away.startAt, away.endAt, now)}).
        </strong>{' '}
        {left ? ask : capped ? `All ${cap} of it that can count is counted.` : 'All of it is counted.'}
      </p>
      {shown.map((o) => (
        <OfferRow key={o.issue.id} away={away} offer={o} busy={busy} run={run} now={now} />
      ))}
      <div className="away-foot">
        {left && (
          <IssuePicker
            items={others}
            label={shown.length ? 'Another issue…' : 'Pick an issue…'}
            disabled={busy}
            onPick={(id) => setPicked((p) => [...p, id])}
            onFound={(i) => pickFound(i.id)}
          />
        )}
        <button
          className="btn small"
          disabled={busy}
          onClick={() => run(() => estate.invoke('time.dismissAway', { awayId: away.id }))}
        >
          {!left ? 'Done' : counted ? "The rest wasn't work" : "Wasn't work"}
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
