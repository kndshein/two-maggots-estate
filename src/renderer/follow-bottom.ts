import { useLayoutEffect, useRef } from 'react';

/** Within this many pixels of the end, a list counts as at the bottom and follows what's added. */
export const NEAR_BOTTOM = 40;

/**
 * A list that runs oldest first stays at its newest as things come in, unless the person has
 * scrolled up to read (ME-204). A new `opened` (another thread), or the list shown afresh
 * (Needs-you's, after it emptied), starts it at the newest again; `added` changes whenever
 * something may have come in.
 */
export function useFollowBottom<T extends HTMLElement>(opened: unknown, added: unknown) {
  const ref = useRef<T>(null);
  const following = useRef(true);
  const shownRef = useRef<T | null>(null);
  const onScroll = () => {
    const el = ref.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
  };
  useLayoutEffect(() => {
    following.current = true;
  }, [opened]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el !== shownRef.current) {
      shownRef.current = el;
      following.current = true;
    }
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [opened, added]);
  return { ref, following, onScroll };
}
