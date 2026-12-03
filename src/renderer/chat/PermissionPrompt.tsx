import { useState } from 'react';
import { attempt } from '../store/app';
import type { PendingPermission } from '../store/chat';
import { estate } from '../estate';
import { toolTarget } from './tool-format';

export function PermissionPrompt({ p }: { p: PendingPermission }) {
  const [busy, setBusy] = useState(false);
  const [showInput, setShowInput] = useState(false);

  const respond = async (allow: boolean) => {
    setBusy(true);
    await attempt(() =>
      estate.invoke('permissions.respond', {
        requestId: p.requestId,
        decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'The person denied this.' },
      }),
    );
    setBusy(false);
  };

  return (
    <div className="permission" role="group" aria-label={`Permission request for ${p.tool}`}>
      <div className="permission-title">
        Wants to use <strong>{p.tool}</strong>
        <span className="permission-target">{toolTarget(p.tool, p.input)}</span>
      </div>
      <button className="link" onClick={() => setShowInput(!showInput)}>
        {showInput ? 'Hide details' : 'Show details'}
      </button>
      {showInput && <pre>{JSON.stringify(p.input, null, 2)}</pre>}
      <div className="permission-actions">
        <button className="btn allow" disabled={busy} onClick={() => void respond(true)}>
          Allow
        </button>
        <button className="btn deny" disabled={busy} onClick={() => void respond(false)}>
          Deny
        </button>
      </div>
    </div>
  );
}
