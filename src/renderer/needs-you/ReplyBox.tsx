// The box to answer an ask in words, in Needs-you or on a room's page: a
// question with no options to pick, or a prompt that's gone (late).

import { useState } from 'react';
import type { Ask } from '../../shared/threads';
import { sendKey } from '../chat/composer-keys';
import { summaryLine } from '../chat/report';
import { estate } from '../estate';
import { attempt } from '../store/app';
import { answerInForm, cardDraftKey, useDrafts } from '../store/drafts';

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

  const shown = ask.unsent ? unsentLine(ask.unsent, draft.includes(ask.unsent.text)) : note;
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

/**
 * What an ask's form says of the person's answer that never went: it's back
 * in the box (store/needs-you puts it there), or what it was if they've
 * typed over it.
 */
const unsentLine = (unsent: NonNullable<Ask['unsent']>, back: boolean) =>
  `Your last answer wasn't sent (${unsent.reason}).${back ? " It's back in the box to send again." : ` It was: “${summaryLine(unsent.text)}”`}`;

/** {@link unsentLine} for an ask's form that keeps its own boxes (QuestionForm): each answer goes back to its own. */
export function useUnsentLine(ask: Ask): string | undefined {
  const back = useDrafts((s) => !!ask.unsent && answerInForm(s.drafts, ask, ask.unsent.text).back);
  return ask.unsent && unsentLine(ask.unsent, back);
}
