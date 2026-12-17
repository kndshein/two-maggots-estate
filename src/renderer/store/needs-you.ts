// What waits on the person, for the window. Since ME-224 it's worked out from
// the threads (useThreads): Needs-you's rows, the pills, the rooms' yellow
// cards, the taskbar badge.

import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { answerInForm, askBackKey, putAnswerBack, useDrafts } from './drafts';
import { useThreads } from './threads';
import {
  agentWaitsOn,
  roomsWaiting,
  roomWaitingAsk,
  type AskWaitsOn,
  type ThreadSummary,
} from '../../shared/threads';

/**
 * Drops half-typed answers to asks no longer open, and puts an answer that
 * never went back in its ask's form, unless something's typed or picked
 * there. Once only, across restarts too (askBackKey): one cleared stays clear
 * until the ask closes or another answer to it is lost.
 */
function keepDrafts(): void {
  const open = new Set<string>();
  const { drafts, keepCards, setDraft } = useDrafts.getState();
  for (const s of useThreads.getState().threads)
    for (const a of s.asks) {
      open.add(a.id);
      if (!a.unsent) continue;
      const mark = String(a.unsent.createdAt);
      if (drafts[askBackKey(a.id)] === mark) continue;
      setDraft(askBackKey(a.id), mark);
      if (answerInForm(drafts, a, a.unsent.text).empty) putAnswerBack(a, a.unsent.text);
    }
  keepCards(open);
}

// Only once the threads come (never on a history fetched): an empty list before then isn't "nothing open".
useThreads.subscribe((s, prev) => {
  if (s.threads !== prev.threads) keepDrafts();
});

/** The rooms with a thread waiting on the person (their card turns yellow, their tile too). */
export function useRoomsWaiting(): Set<string> {
  const threads = useThreads((s) => s.threads);
  return useMemo(() => roomsWaiting(threads), [threads]);
}

/**
 * The ask a room's card takes the person to, while a thread about the room
 * waits on them (the card is yellow then); null while nothing does.
 */
export function useRoomWaitingAsk(roomId: string): ReturnType<typeof roomWaitingAsk> {
  // Shallow: a new object for the same ask isn't a change.
  return useThreads(useShallow((s) => roomWaitingAsk(roomId, s.threads)));
}

/** How many rows Needs-you shows: the sidebar's count and the taskbar badge. */
export const useNeedsYouCount = (): number => useThreads((s) => s.waiting.length);

/**
 * What the majordomo's pill says it waits on. Its asks in a room's thread are
 * the room's (its card turns yellow), so only those about no room count, and
 * its own live prompts wherever they are (nothing else answers those). One
 * of its own that waits on the majordomo has the person's answer on its way
 * to it: it waits on nobody, not on itself.
 */
export function majordomoWaitsOn(leadId: string, threads: readonly ThreadSummary[]): AskWaitsOn | null {
  return agentWaitsOn(
    leadId,
    threads.map((s) => ({
      ...s,
      asks: s.asks.filter((a) => a.waitsOn === 'papa' && (!s.thread.roomId || a.kind === 'permission')),
    })),
  );
}
