// "What were you doing?" when the person comes back (ME-152, ME-224): the bar
// above the status bar shows the latest time away, and the Time page lists
// them all, with the same controls. One question: testing (the UAT timer ran),
// at my desk (an agent ran), working on an issue, or away. Each counts all of
// the gap, or a step of it from when they left.

import { useEffect, useState } from 'react';
import { AWAY_MIN_MS, type AwayOffer, type TimeAway } from '../shared/models';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { formatMs } from './issue-clock';
import { IssueLink, dayWords } from './issue-time';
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

/** A choice's buttons: all of it, or a step of it from when they left; what's counted, with Undo. */
function CountButtons({
  maxMs,
  minutes,
  countedMs,
  busy,
  all,
  count,
  undo,
}: {
  maxMs: number;
  minutes: number[];
  countedMs: number;
  busy: boolean;
  /** The "all of it" button's word: Count, Keep. */
  all: string;
  count: (minutes?: number) => void;
  undo?: () => void;
}) {
  const canCount = maxMs >= AWAY_MIN_MS;
  return (
    <>
      {canCount && (
        <button
          className={countAllPrimary(maxMs) ? 'btn small primary' : 'btn small'}
          disabled={busy}
          onClick={() => count()}
        >
          {all} {formatMs(maxMs)}
        </button>
      )}
      {canCount &&
        minutes.map((m) => (
          <button key={m} className="btn small" disabled={busy} onClick={() => count(m)}>
            {stepLabel(m)}
          </button>
        ))}
      {countedMs > 0 && undo && (
        <span className="muted">
          {formatMs(countedMs)} counted ·{' '}
          <button className="link" disabled={busy} onClick={undo}>
            Undo
          </button>
        </span>
      )}
    </>
  );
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
  const note =
    offer.loggedAt !== null && offer.countedMs === 0
      ? `Its time was ${loggedWords(offer.loggedAt, now)}: counting it is rework.`
      : null;
  return (
    <div className="away-offer">
      <span className="away-choice">Working on</span>
      <IssueLink issue={offer.issue} project={offer.project} />
      <div className="away-offer-btns">
        {note && <span className="muted">{note}</span>}
        <CountButtons
          maxMs={offer.maxMs}
          minutes={offer.minutes}
          countedMs={offer.countedMs}
          busy={busy}
          all="Count"
          count={count}
          undo={() =>
            run(() => estate.invoke('time.uncountAway', { awayId: away.id, issueId: offer.issue.id }))
          }
        />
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
  const left = away.leftMs >= AWAY_MIN_MS || away.testing !== null;
  const { testing, desk } = away;
  const ask = capped
    ? `Up to ${cap} of it can count, from when you left${counted ? `, and ${formatMs(away.leftMs)} of that isn't counted yet` : ''}. What were you doing?`
    : `${counted ? `${formatMs(away.leftMs)} of it isn't counted yet. ` : ''}What were you doing? A step counts that much from when you left.`;

  return (
    <div className="away-prompt">
      <p className="away-head">
        <strong>
          You were away {formatMs(away.endAt - away.startAt)} ({awayWhen(away.startAt, away.endAt, now)}).
        </strong>{' '}
        {testing && `The UAT timer ran on ${testing.issue.id} for ${formatMs(testing.ms)} of it. `}
        {left ? ask : capped ? `All ${cap} of it that can count is counted.` : 'All of it is counted.'}
      </p>
      {testing && (
        <div className="away-offer">
          <span className="away-choice">Testing</span>
          <IssueLink issue={testing.issue} />
          <div className="away-offer-btns">
            <CountButtons
              maxMs={testing.ms}
              minutes={testing.minutes}
              countedMs={0}
              busy={busy}
              all="Keep"
              count={(minutes) => run(() => estate.invoke('time.keepUat', { awayId: away.id, minutes }))}
            />
          </div>
        </div>
      )}
      {desk && (desk.maxMs >= AWAY_MIN_MS || desk.countedMs > 0) && (
        <div className="away-offer">
          <span className="away-choice">At my desk</span>
          <span className="muted">agents ran: their time counts, shared by their issues</span>
          <div className="away-offer-btns">
            <CountButtons
              maxMs={desk.maxMs}
              minutes={desk.minutes}
              countedMs={desk.countedMs}
              busy={busy}
              all="Count"
              count={(minutes) => run(() => estate.invoke('time.deskAway', { awayId: away.id, minutes }))}
              undo={() => run(() => estate.invoke('time.undeskAway', { awayId: away.id }))}
            />
          </div>
        </div>
      )}
      {shown.map((o) => (
        <OfferRow key={o.issue.id} away={away} offer={o} busy={busy} run={run} now={now} />
      ))}
      <div className="away-foot">
        {away.leftMs >= AWAY_MIN_MS && (
          <IssuePicker
            items={others}
            label={shown.length ? 'Working on another issue…' : 'Working on an issue…'}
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
          {!left ? 'Done' : counted ? 'The rest: away' : 'Away'}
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
