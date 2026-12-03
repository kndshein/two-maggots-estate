import { useState } from 'react';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';

export function StatusBar() {
  const logins = useAppState((s) => s.logins);
  const setLogins = useAppState((s) => s.setLogins);
  const [checking, setChecking] = useState(false);

  const refresh = async () => {
    setChecking(true);
    const res = await attempt(() => estate.invoke('engines.loginStatus', { refresh: true }));
    if (res) setLogins(res);
    setChecking(false);
  };

  return (
    <footer className="statusbar">
      {logins.length === 0 && <span className="login">Checking Claude login…</span>}
      {logins.map((l) => (
        <span key={l.engine} className={`login ${l.ok ? 'login-ok' : 'login-bad'}`} title={l.detail}>
          <span className="dot" aria-hidden />
          {l.displayName}: {l.detail}
        </span>
      ))}
      <button className="link" onClick={() => void refresh()} disabled={checking}>
        {checking ? 'Checking…' : 'Recheck'}
      </button>
    </footer>
  );
}
