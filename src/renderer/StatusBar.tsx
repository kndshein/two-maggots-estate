import { useEffect, useState, type CSSProperties } from 'react';
import type { EngineLogin } from '../shared/ipc';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { useRestartToUpdate } from './update-actions';
import { current, loginLabel, loginTooltip, nextReset, resetClock } from './usage-format';
import { ENGINE_LABEL } from './status';
import { ENGINE_ICON, Icon } from './icons';
import { formatMs } from './issue-clock';
import { UAT_MAX_MS, uatEnd } from '../shared/models';

export function StatusBar() {
  const logins = useAppState((s) => s.logins);
  const setLogins = useAppState((s) => s.setLogins);
  const updateReady = useAppState((s) => s.update?.state === 'ready');
  const hold = useAppState((s) => s.hold);
  const [checking, setChecking] = useState(false);
  const { restarting, restart } = useRestartToUpdate();
  // Main leaves out limits that had already reset when it sent them; this
  // drops the ones that reset while shown, even if nothing else changes.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const at = nextReset(logins, Date.now());
    if (at === undefined) return;
    const wait = Math.min(at - Date.now() + 1000, 2 ** 31 - 1);
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [logins, now]);

  const refresh = async () => {
    if (checking) return;
    setChecking(true);
    const res = await attempt(() => estate.invoke('engines.loginStatus', { refresh: true }));
    if (res) setLogins(res);
    setChecking(false);
  };

  return (
    <footer className="statusbar">
      {!hold && logins.length === 0 && <span className="login">Checking…</span>}
      {logins.map((l) => (
        <span
          key={l.engine}
          className={`login ${l.ok ? 'login-ok' : 'login-bad'}`}
          title={loginTooltip(l, now)}
          // An image to assistive tech: read as its label, not as the glyphs inside.
          role="img"
          aria-label={loginLabel(l, now)}
        >
          <Login l={l} now={now} />
        </span>
      ))}
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus, and its new label wouldn't be read. */}
      {!hold && (
        <button
          className="icon recheck"
          title={checking ? 'Checking…' : 'Recheck'}
          aria-label={checking ? 'Checking sign-in and usage…' : 'Recheck sign-in and usage'}
          aria-busy={checking}
          aria-disabled={checking}
          onClick={() => void refresh()}
        >
          <Icon name="refresh" />
        </button>
      )}
      <UatEntry />
      {updateReady && (
        <button
          className="update-ready"
          title="Restarts into the new version. Like quitting, it stops any agent mid-task (it asks first if any are). Or quit as usual: the next start is the new version."
          disabled={restarting}
          onClick={restart}
        >
          {restarting ? 'Restarting…' : '↑ Restart to update'}
        </button>
      )}
      <Clock />
    </footer>
  );
}

/** What's left of the limit, as a ring that drains and turns from green through yellow to red. */
function UsageRing({ left }: { left: number }) {
  const r = 7;
  const run = 2 * Math.PI * r;
  return (
    <span className="usage-ring" style={{ '--ring-left': `${left}%` } as CSSProperties}>
      <svg viewBox="0 0 18 18" aria-hidden>
        <circle cx="9" cy="9" r={r} className="usage-ring-track" />
        <circle
          cx="9"
          cy="9"
          r={r}
          className="usage-ring-left"
          strokeDasharray={`${(run * Math.min(100, Math.max(0, left))) / 100} ${run}`}
          // Round caps would draw a dot for an empty ring.
          strokeLinecap={left > 0 ? 'round' : 'butt'}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className={left >= 100 ? 'usage-ring-n usage-ring-full' : 'usage-ring-n'}>{left}</span>
    </span>
  );
}

/** One engine's entry: its mark, then the ring and the reset time once a 5-hour limit is known. */
function Login({ l, now }: { l: EngineLogin; now: number }) {
  const limit = l.ok ? current(l, '5-hour', now) : undefined;
  return (
    <>
      <span className="engine-mark" style={{ maskImage: `url("${ENGINE_ICON[l.engine]}")` }} aria-hidden />
      {ENGINE_LABEL[l.engine]}
      {!l.ok && ': error'}
      {limit && <UsageRing left={limit.leftPercent} />}
      {limit?.resetsAt && <span className="usage-reset">{resetClock(limit.resetsAt)}</span>}
    </>
  );
}

/** The UAT timer running: its issue, how long so far, and Stop. */
function UatEntry() {
  const uat = useAppState((s) => s.uat);
  const [now, setNow] = useState(() => Date.now());
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!uat) return;
    const tick = () => setNow(Date.now());
    // Right away too: the clock may have last ticked long before this timer started.
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [uat]);
  if (!uat) return null;
  const stop = async () => {
    setStopping(true);
    await attempt(() => estate.invoke('time.uatStop', {}));
    setStopping(false);
  };
  // Only what counts: not past the cap, nor on past when main last saw it run (the app hung).
  const ms = Math.max(0, uatEnd(uat, now) - uat.startedAt);
  return (
    <span
      className="uat-timer"
      title={`Timing UAT on ${uat.issue.id} ${uat.issue.title}. It stops itself after ${UAT_MAX_MS / 3_600_000} h.`}
    >
      <span className="uat-dot" aria-hidden />
      UAT {uat.issue.id} {formatMs(ms)}
      <button className="link" disabled={stopping} onClick={() => void stop()}>
        Stop
      </button>
    </span>
  );
}

/** The system clock, at the bar's right end. */
function Clock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // On the minute, so it turns over with Windows' own clock.
    let t = setTimeout(
      function tick() {
        setNow(Date.now());
        t = setTimeout(tick, 60_000 - (Date.now() % 60_000));
      },
      60_000 - (Date.now() % 60_000),
    );
    return () => clearTimeout(t);
  }, []);
  return (
    <time className="status-clock" dateTime={new Date(now).toISOString()}>
      {resetClock(now)}
    </time>
  );
}
