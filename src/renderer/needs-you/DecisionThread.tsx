// The messages on a Needs-you decision, oldest first, as lines: who wrote it, and beside
// that what they said. The card only hands them over, so how they look is all in here and
// the .ny-thread styles.

import { useLayoutEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../../shared/models';
import { Markdown } from '../chat/Markdown';
import { useTranscriptMeta } from '../chat/transcript';

/** How tall a message shows before it folds, in px (as in the CSS). */
const FOLD_PX = 260;

/** With more messages than this, all but the newest can be hidden. */
const HIDES_ABOVE = 3;

/** A message's text, folded when tall. */
function Foldable({ text }: { text: string }) {
  const [unfolded, setUnfolded] = useState(false);
  const [long, setLong] = useState(false);
  const el = useRef<HTMLDivElement>(null);
  // Watched, as the window's width changes how tall the text is.
  useLayoutEffect(() => {
    const div = el.current;
    if (!div) return;
    const measure = () => setLong(div.scrollHeight > FOLD_PX + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(div);
    return () => ro.disconnect();
  }, [text]);
  return (
    <div className="ny-foldable">
      <div className="msg">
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
  const [open, setOpen] = useState(true);
  const rows = useTranscriptMeta(messages);
  const folds = messages.length > HIDES_ABOVE;
  return (
    <div className="ny-thread">
      {folds && (
        <button className="link ny-earlier" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide earlier messages' : `${messages.length - 1} earlier messages`}
        </button>
      )}
      <div className="ny-lines">
        {(folds && !open ? rows.slice(-1) : rows).map(({ message: { id, body }, meta }) =>
          body.type === 'user' || body.type === 'assistant' ? (
            <div key={id} className="ny-line" title={meta.title}>
              {body.type === 'assistant' ? (
                <span className="from name-lead">Majordomo</span>
              ) : (
                // Not the person's if it has a sender: a report that raised the decision.
                <span className="from">{body.from ?? 'You'}</span>
              )}
              <Foldable text={body.text} />
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}
