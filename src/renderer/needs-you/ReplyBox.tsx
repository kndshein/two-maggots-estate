// The box on a Needs-you card to reply to its agent there: a decision's, or finished work's or an error's.

import { useEffect, useState } from 'react';
import type { NeedsYouItem } from '../../shared/models';
import { sendKey } from '../chat/composer-keys';
import { summaryLine } from '../chat/report';
import { estate } from '../estate';
import { attempt } from '../store/app';
import { cardDraftKey, useDrafts } from '../store/drafts';

/** Unsent answers (by their note's time) put back in their box already this run, so clearing one keeps it clear. */
const restored = new Set<string>();

/**
 * The reply goes to the card's agent as the person's own message, and the card
 * leaves (a decision, until it's needed again). Half-typed ones are kept per
 * card, like the chat's drafts.
 */
export function ReplyBox({
  item,
  to,
  label,
  note,
}: {
  item: NeedsYouItem;
  /** Who reads it, as the box names them. */
  to: string;
  label: string;
  /** Shown under the box, unless the last reply never went. */
  note: string;
}) {
  const key = cardDraftKey(item.id);
  const draft = useDrafts((s) => s.drafts[key] ?? '');
  const setDraft = useDrafts((s) => s.setDraft);
  const [sending, setSending] = useState(false);
  // A reply that never went goes back in the box, unless something's typed there.
  const unsent = item.unsent;
  useEffect(() => {
    const mark = unsent && `${item.id}:${unsent.createdAt}`;
    if (!unsent || !mark || restored.has(mark)) return;
    restored.add(mark);
    if (!useDrafts.getState().drafts[key]) setDraft(key, unsent.text);
  }, [unsent, item.id, key, setDraft]);

  const send = async () => {
    const reply = draft.trim();
    if (!reply || sending) return;
    setSending(true);
    setDraft(key, '');
    const sent = await attempt(async () => {
      await estate.invoke('needsYou.reply', { id: item.id, text: reply });
      return true;
    });
    // It didn't go: put the text back, unless something new was typed meanwhile.
    if (!sent) setDraft(key, useDrafts.getState().drafts[key] || reply);
    setSending(false);
  };

  const word = item.kind === 'decision' ? 'answer' : 'reply';
  return (
    <>
      <div className="ny-reply">
        <textarea
          value={draft}
          aria-label={label}
          placeholder={`Your ${word} to ${to}… (Enter to send, Shift+Enter for a new line)`}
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
      <p className="muted">
        {unsent
          ? `Your last ${word} wasn't sent (${unsent.reason}).${draft.includes(unsent.text) ? " It's back in the box to send again." : ` It was: “${summaryLine(unsent.text)}”`}`
          : note}
      </p>
    </>
  );
}
