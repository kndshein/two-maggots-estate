// The threads (ME-224) as the window has them: every summary and what Needs-you
// shows, both from the threads-changed event, and the histories opened so far.

import { create } from 'zustand';
import { estate } from '../estate';
import type { NeedsYouRow, ThreadHistory, ThreadSummary } from '../../shared/threads';

interface ThreadsState {
  /** Newest first. */
  threads: ThreadSummary[];
  waiting: NeedsYouRow[];
  /** Whether `threads` came from main yet: before, an ask not among them isn't closed, only not known. */
  loaded: boolean;
  /** By thread id, the histories looked up (kept fresh while open, see `load`). */
  histories: Record<string, ThreadHistory>;
  set(threads: ThreadSummary[], waiting: NeedsYouRow[]): void;
  setHistory(history: ThreadHistory): void;
  /** Fetches a thread's history (again, after threads-changed, for one that shows). */
  load(threadId: string): Promise<void>;
}

export const useThreads = create<ThreadsState>((set) => ({
  threads: [],
  waiting: [],
  loaded: false,
  histories: {},
  set: (threads, waiting) => set({ threads, waiting, loaded: true }),
  setHistory: (history) => set((s) => ({ histories: { ...s.histories, [history.thread.id]: history } })),
  load: async (threadId) => {
    const asked = (loads[threadId] = (loads[threadId] ?? 0) + 1);
    const history = await estate.invoke('threads.history', { id: threadId });
    // A later load (after another threads-changed) answered first: this one is older.
    if (asked !== loads[threadId]) return;
    set((s) => ({ histories: { ...s.histories, [threadId]: history } }));
  },
}));

/** By thread id, how many loads were asked for, so only the latest one's answer is kept. */
const loads: Record<string, number> = {};

/** A thread's summary, if it has anything in it. */
export const selectThread =
  (threadId: string | null) =>
  (s: ThreadsState): ThreadSummary | undefined =>
    threadId ? s.threads.find((t) => t.thread.id === threadId) : undefined;
