// A message or question on a Needs-you row, folded when tall.

import { useLayoutEffect, useRef, useState } from 'react';
import { Markdown } from '../chat/Markdown';

/** How tall a message shows before it folds, in px (as in the CSS). */
const FOLD_PX = 260;

/** A message's text, folded when tall. */
export function Foldable({ text }: { text: string }) {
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
