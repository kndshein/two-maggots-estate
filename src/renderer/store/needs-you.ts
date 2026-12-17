// What waits on the person, for the window. Since ME-224 it's worked out from
// the threads (useThreads): Needs-you's rows, the pills, the rooms' honey. The
// old card list (`useNeedsYou`) stays only for what still reads it (the badge,
// the majordomo's chat) until the threads are wired in, then goes.

import { useMemo } from 'react';
import { create } from 'zustand';
import { estate } from '../estate';
import { useDrafts } from './drafts';
import { useThreads } from './threads';
import { waitsOnPerson, type AskedDecision, type NeedsYouItem } from '../../shared/models';
import { agentWaitsOn, roomsWaiting, type AskWaitsOn, type ThreadSummary } from '../../shared/threads';

type Asked = AskedDecision;
export type DecisionItem = NeedsYouItem & { kind: 'decision' };
/** As many as needsYou.decisions takes at once. */
const LOOKUP_BATCH = 500;

interface NeedsYouState {
  /** What waits on the person now, oldest first. */
  items: NeedsYouItem[];
  /** By id, every open decision: an answered one being seen to isn't in `items`. */
  openDecisions: ReadonlyMap<string, DecisionItem>;
  /** The ids of all that's open, in `items` or not (a reply to it is queued, say). */
  openCards: ReadonlySet<string>;
  /** Everything open: replies half-typed to cards not among them are dropped. */
  setItems(items: NeedsYouItem[]): void;
  /** Decisions looked up by id, open or closed (null: no such decision). */
  asked: Record<string, Asked | null>;
  /** Fetches the decisions not looked up yet. */
  lookUp(ids: string[]): void;
}

/** The old card list: replaced by useThreads, kept until the threads are wired in. */
export const useNeedsYou = create<NeedsYouState>((set, get) => ({
  items: [],
  openDecisions: new Map(),
  openCards: new Set(),
  asked: {},
  lookUp: (ids) => {
    const missing = [...new Set(ids)].filter((id) => !(id in get().asked));
    if (!missing.length) return;
    // Marked first, so a re-render doesn't ask again while this one's out.
    set((s) => ({ asked: { ...s.asked, ...Object.fromEntries(missing.map((id) => [id, null])) } }));
    for (let i = 0; i < missing.length; i += LOOKUP_BATCH)
      void estate.invoke('needsYou.decisions', { ids: missing.slice(i, i + LOOKUP_BATCH) }).then(
        (found) => set((s) => ({ asked: { ...s.asked, ...found } })),
        // Left as not found: asking again on every render would never stop if it keeps failing.
        () => undefined,
      );
  },
  setItems: (items) => {
    const openDecisions = new Map(
      items.flatMap((i) => (i.kind === 'decision' ? [[i.id, i as DecisionItem] as const] : [])),
    );
    const openCards = new Set(items.map((i) => i.id));
    set({ items: items.filter(waitsOnPerson), openDecisions, openCards });
    keepDrafts();
  },
}));

/**
 * Drops half-typed answers to asks no longer open. An ask's id is its old
 * card's (both are needs_you rows), so while both lists are fed, what either
 * has open is kept.
 */
function keepDrafts(): void {
  const open = new Set(useNeedsYou.getState().openCards);
  for (const s of useThreads.getState().threads) for (const a of s.asks) open.add(a.id);
  useDrafts.getState().keepCards(open);
}

// Only once the threads come (never on a history fetched): an empty list before then isn't "nothing open".
useThreads.subscribe((s, prev) => {
  if (s.threads !== prev.threads) keepDrafts();
});

/** The rooms with a thread waiting on the person (their card turns honey, their tile too). */
export function useRoomsWaiting(): Set<string> {
  const threads = useThreads((s) => s.threads);
  return useMemo(() => roomsWaiting(threads), [threads]);
}

/** Whether a thread about the room waits on the person. */
export function useWaitsIn(roomId: string): boolean {
  return useThreads((s) => roomsWaiting(s.threads).has(roomId));
}

/** How many rows Needs-you shows: the sidebar's count (the taskbar badge still reads useNeedsYou until the threads are wired in). */
export const useNeedsYouCount = (): number => useThreads((s) => s.waiting.length);

/**
 * What the majordomo's pill says it waits on. Its asks in a room's thread are
 * the room's (its card turns honey), so only those about no room count, and
 * its own live prompts wherever they are (nothing else answers those).
 */
export function majordomoWaitsOn(leadId: string, threads: readonly ThreadSummary[]): AskWaitsOn | null {
  return agentWaitsOn(
    leadId,
    threads.map((s) => (s.thread.roomId ? { ...s, asks: s.asks.filter((a) => a.kind === 'permission') } : s)),
  );
}
