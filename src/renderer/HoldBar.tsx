// The data folder is on hold (ME-166): what that means, above the status bar on
// every page, and for a copy, the way out of it.

import { useState } from 'react';
import type { Hold } from '../shared/models';
import { estate } from './estate';
import { attempt } from './store/app';

/** Asks first: what was queued or under way in the copy starts for real. */
function UseCopyDialog({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const use = async () => {
    setBusy(true);
    // Once it works, the app restarts: the button stays off until then.
    const started = await attempt(async () => {
      await estate.invoke('hold.use', {});
      return true;
    });
    if (!started) setBusy(false);
  };
  return (
    <div className="dialog-backdrop" onMouseDown={busy ? undefined : onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-label="Use this copy as my real data"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>Use this copy as my real data?</h3>
        <p>
          <strong>Close the app on the original folder first</strong>, and don’t use it again, or the same
          work runs twice.
        </p>
        <p>The app restarts, and then:</p>
        <ul>
          <li>Queued and paused work can start, and messages that didn’t reach the Majordomo are sent.</li>
          <li>Agents carry on in the same sessions and folders as in the original.</li>
          <li>Time not logged to Harvest yet is logged from here, even if the original logged it too.</li>
        </ul>
        <div className="dialog-actions">
          <button className="btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void use()}>
            {busy ? 'Restarting…' : 'Use this copy'}
          </button>
        </div>
      </div>
    </div>
  );
}

function words(hold: Hold): { title: string; text: string } {
  const looking = 'You can look around, but nothing runs or changes.';
  if (hold.why === 'sample') return { title: 'This is made-up sample data.', text: looking };
  if (hold.from === null) return { title: 'This data may be a copy, so it’s on hold.', text: looking };
  return { title: 'This data is a copy, so it’s on hold.', text: `It’s from ${hold.from}. ${looking}` };
}

export function HoldBar({ hold }: { hold: Hold }) {
  const [asking, setAsking] = useState(false);
  const { title, text } = words(hold);
  return (
    <section className="away-bar hold-bar" aria-label="On hold">
      <p>
        <strong>{title}</strong> {text}
      </p>
      {hold.canUse && (
        <button className="btn small" onClick={() => setAsking(true)}>
          Use this copy as my real data
        </button>
      )}
      {asking && <UseCopyDialog onClose={() => setAsking(false)} />}
    </section>
  );
}
