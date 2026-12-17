// The box to answer an ask in words, in Needs-you or on a room's page: a
// question with no options to pick, or a prompt that's gone (late).

import { useEffect, useState } from 'react';
import type { Ask } from '../../shared/threads';
import { sendKey } from '../chat/composer-keys';
import { summaryLine } from '../chat/report';
import { estate } from '../estate';
import { attempt } from '../store/app';
import { cardDraftKey, useDrafts } from '../store/drafts';

/** Unsent answers (by their note's time) put back in their box already this run, so clearing one keeps it clear. */
const restored = new Set<string>();

/**
 * The answer goes through asks.answer, to whoever asked, and the ask closes
 * everywhere. Half-typed ones are kept per ask, like the chat's drafts.
 */
export function ReplyBox({
  ask,
  to,
  label,
  note,
}: {
  ask: Pick<Ask, 'id' | 'unsent'>;
  /** Who reads it, as the box names them. */
  to: string;
  label: string;
  /** Shown under the box, unless the last answer never went. */
  note?: string;
}) {
  const key = cardDraftKey(ask.id);
  const draft = useDrafts((s) => s.drafts[key] ?? '');
  const setDraft = useDrafts((s) => s.setDraft);
  const [sending, setSending] = useState(false);
  // An answer that never went goes back in the box, unless something's typed there.
  const unsent = ask.unsent;
  useEffect(() => {
    const mark = unsent && `${ask.id}:${unsent.createdAt}`;
    if (!unsent || !mark || restored.has(mark)) return;
    restored.add(mark);
    if (!useDrafts.getState().drafts[key]) setDraft(key, unsent.text);
  }, [unsent, ask.id, key, setDraft]);

  const send = async () => {
    const answer = draft.trim();
    if (!answer || sending) return;
    setSending(true);
    setDraft(key, '');
    const sent = await attempt(async () => {
      await estate.invoke('asks.answer', { id: ask.id, answer });
      return true;
    });
    // It didn't go: put the text back, unless something new was typed meanwhile.
    if (!sent) setDraft(key, useDrafts.getState().drafts[key] || answer);
    setSending(false);
  };

  const shown = unsent
    ? `Your last answer wasn't sent (${unsent.reason}).${draft.includes(unsent.text) ? " It's back in the box to send again." : ` It was: “${summaryLine(unsent.text)}”`}`
    : note;
  return (
    <>
      <div className="ny-reply">
        <textarea
          value={draft}
          aria-label={label}
          placeholder={`Your answer to ${to}… (Enter to send, Shift+Enter for a new line)`}
          rows={2}
          onChange={(e) => setDraft(key, e.target.value)}
          onKeyDown={(e) => {
            if (sendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="btn small primary" onClick={() => void send()} disabled={!draft.trim() || sending}>
          Send
        </button>
      </div>
      {shown && <p className="muted">{shown}</p>}
    </>
  );
}
