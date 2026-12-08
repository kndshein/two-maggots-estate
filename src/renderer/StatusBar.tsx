import { useEffect, useState } from 'react';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import { loginSummary, loginTooltip, nextReset } from './usage-format';
import { TimeStrip } from './TimeStrip';

export function StatusBar() {
  const logins = useAppState((s) => s.logins);
  const setLogins = useAppState((s) => s.setLogins);
  const updateReady = useAppState((s) => s.updateReady);
  const [checking, setChecking] = useState(false);
  const [restarting, setRestarting] = useState(false);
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
    setChecking(true);
    const res = await attempt(() => estate.invoke('engines.loginStatus', { refresh: true }));
    if (res) setLogins(res);
    setChecking(false);
  };

  return (
    <footer className="statusbar">
      {logins.length === 0 && <span className="login">Checking logins…</span>}
      {logins.map((l) => (
        <span
          key={l.engine}
          className={`login ${l.ok ? 'login-ok' : 'login-bad'}`}
          title={loginTooltip(l, now)}
        >
          <span className="dot" aria-hidden />
          {l.displayName}: {loginSummary(l, now)}
        </span>
      ))}
      <button className="link" onClick={() => void refresh()} disabled={checking}>
        {checking ? 'Checking…' : 'Recheck'}
      </button>
      {updateReady && (
        <button
          className="update-ready"
          title="Restarts into the new version. Like quitting, it stops any agent mid-reply. Or quit as usual: the next start is the new version."
          disabled={restarting}
          onClick={() => {
            setRestarting(true);
            void attempt(() => estate.invoke('updates.restart', {})).then((ok) => {
              if (ok === undefined) setRestarting(false);
            });
          }}
        >
          {restarting ? 'Restarting…' : 'Update ready: restart'}
        </button>
      )}
      <TimeStrip />
    </footer>
  );
}
