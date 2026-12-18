import { useLayoutEffect, useRef, type RefObject } from 'react';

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
  useBottomOnResize(ref, () => following.current, toEnd);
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

const toEnd = (el: HTMLElement) => {
  el.scrollTop = el.scrollHeight;
};

/**
 * Keeps a following list at its end when its own box changes height: something opening below it (a
 * queue, the box a question is answered in, a taller composer) shortens it with no scroll or
 * content change to tell. `content`: a part of the list that can grow or shrink in place, likewise
 * untold (what waits at the bottom of a chat). `following` and `toBottom` are read as it changes, so
 * needn't be stable.
 */
export function useBottomOnResize<T extends HTMLElement>(
  ref: RefObject<T | null>,
  following: () => boolean,
  toBottom: (el: T) => void,
  content?: RefObject<HTMLElement | null>,
): void {
  const latest = useRef({ following, toBottom });
  const observed = useRef<{ el: T; part: HTMLElement | null; observer: ResizeObserver } | null>(null);
  // Each render: the list's element can come and go (a view shown afresh) with nothing else changing.
  useLayoutEffect(() => {
    latest.current = { following, toBottom };
    const el = ref.current;
    const part = content?.current ?? null;
    if (observed.current?.el === el && observed.current.part === part) return;
    observed.current?.observer.disconnect();
    observed.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const watched = part ? [el, part] : [el];
    const heights = watched.map((w) => w.clientHeight);
    const observer = new ResizeObserver(() => {
      const now = watched.map((w) => w.clientHeight);
      if (now.every((h, i) => h === heights[i])) return;
      heights.splice(0, heights.length, ...now);
      if (latest.current.following()) latest.current.toBottom(el);
    });
    for (const w of watched) observer.observe(w);
    observed.current = { el, part, observer };
  });
  useLayoutEffect(
    () => () => {
      observed.current?.observer.disconnect();
      observed.current = null;
    },
    [],
  );
}
