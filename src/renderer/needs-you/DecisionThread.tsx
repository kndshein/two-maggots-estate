// The messages on a Needs-you decision, oldest first, as lines: who wrote it, and beside
// that what they said. The card only hands them over, so how they look is all in here and
// the .ny-thread styles.

import { useState } from 'react';
import type { ChatMessage } from '../../shared/models';
import { useTranscriptMeta } from '../chat/transcript';
import { Foldable } from './Foldable';

/** With more messages than this, all but the newest can be hidden. */
const HIDES_ABOVE = 3;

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
