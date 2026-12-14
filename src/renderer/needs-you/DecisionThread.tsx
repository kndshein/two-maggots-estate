// The messages on a Needs-you decision, oldest first, as the chat's bubbles. The card
// only hands them over, so how they look is all in here and the .ny-thread styles.

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../../shared/models';
import { Markdown } from '../chat/Markdown';
import { TranscriptRow, useTranscriptMeta } from '../chat/transcript';

/** How tall a message shows before it folds, in px (as in the CSS). */
const FOLD_PX = 260;

/** Up to this many messages show whole: a question, an answer and the follow-up fit without a click. */
const SHOWN_WHOLE = 3;

/** A message's bubble, folded when tall. */
function Bubble({ text, className }: { text: string; className: string }) {
  const [unfolded, setUnfolded] = useState(false);
  const [long, setLong] = useState(false);
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => setLong((el.current?.scrollHeight ?? 0) > FOLD_PX + 1), [text]);
  return (
    <div className="ny-foldable">
      <div className={`msg ${className}`}>
        <div ref={el} className={long && !unfolded ? 'folded' : undefined}>
          <Markdown text={text} />
        </div>
      </div>
      {long && (
        <button className="link" aria-expanded={unfolded} onClick={() => setUnfolded((u) => !u)}>
          {unfolded ? 'Show less' : 'Show full message'}
        </button>
      )}
    </div>
  );
}

export function DecisionThread({ messages }: { messages: ChatMessage[] }) {
  const [open, setOpen] = useState(false);
  // Only the newest may still want a reply: what came before it is drawn as dealt with.
  const replied = useMemo(() => new Set(messages.slice(0, -1).map((m) => m.id)), [messages]);
  const rows = useTranscriptMeta(messages, replied);
  const folds = messages.length > SHOWN_WHOLE;
  const earlier = messages.length - 1;
  return (
    <div className="ny-thread">
      {folds && (
        <button className="link ny-earlier" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide earlier messages' : `${earlier} earlier messages`}
        </button>
      )}
      {(folds && !open ? rows.slice(-1) : rows).map(({ message: m, meta }) => (
        <TranscriptRow key={m.id} meta={meta}>
          {(m.body.type === 'user' || m.body.type === 'assistant') && (
            <Bubble
              text={m.body.text}
              // A report that asked is drawn as the majordomo's, on its side.
              className={meta.side === 'user' ? 'msg-user' : 'msg-assistant'}
            />
          )}
        </TranscriptRow>
      ))}
    </div>
  );
}
