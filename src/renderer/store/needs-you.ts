// What waits on the person, for the window. Since ME-224 it's worked out from
// the threads (useThreads): Needs-you's rows, the pills, the rooms' honey, the
// taskbar badge.

import { useMemo } from 'react';
import { useDrafts } from './drafts';
import { useThreads } from './threads';
import { agentWaitsOn, roomsWaiting, type AskWaitsOn, type ThreadSummary } from '../../shared/threads';

/** Drops half-typed answers to asks no longer open. */
function keepDrafts(): void {
  const open = new Set<string>();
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

/** How many rows Needs-you shows: the sidebar's count and the taskbar badge. */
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
