import { useEffect, useState } from 'react';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { useRestartToUpdate } from './update-actions';
import { loginEntry, loginLabel, loginTooltip, nextReset } from './usage-format';
import { lab } from './lab/flags';
import { LabClock, LabLogin } from './lab/StatusBits';
import { glyph } from './lab/icons';

export function StatusBar() {
  const logins = useAppState((s) => s.logins);
  const setLogins = useAppState((s) => s.setLogins);
  const updateReady = useAppState((s) => s.update?.state === 'ready');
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
      {logins.length === 0 && <span className="login">Checking…</span>}
      {logins.map((l) => (
        <span
          key={l.engine}
          className={`login ${l.ok ? 'login-ok' : 'login-bad'}`}
          title={loginTooltip(l, now)}
          // An image to assistive tech: read as its label, not as the glyphs inside.
          role="img"
          aria-label={loginLabel(l, now)}
        >
          {lab('r4-footer') ? (
            <LabLogin l={l} now={now} />
          ) : (
            <>
              <span className="dot" aria-hidden />
              {loginEntry(l, now)}
            </>
          )}
        </span>
      ))}
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus, and its new label wouldn't be read. */}
      <button
        className="icon recheck"
        title={checking ? 'Checking…' : 'Recheck'}
        aria-label={checking ? 'Checking sign-in and usage…' : 'Recheck sign-in and usage'}
        aria-busy={checking}
        aria-disabled={checking}
        onClick={() => void refresh()}
      >
        {glyph('refresh', '⟳')}
      </button>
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
      {lab('r4-footer') && <LabClock />}
    </footer>
  );
}
