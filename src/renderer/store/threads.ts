// The threads (ME-224) as the window has them: every summary and what Needs-you
// shows, both from the threads-changed event, and the histories opened so far.

import { create } from 'zustand';
import { estate } from '../estate';
import type { NeedsYouRow, ThreadHistory, ThreadSummary } from '../../shared/threads';

interface ThreadsState {
  /** Newest first. */
  threads: ThreadSummary[];
  waiting: NeedsYouRow[];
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
  histories: {},
  set: (threads, waiting) => set({ threads, waiting }),
  setHistory: (history) => set((s) => ({ histories: { ...s.histories, [history.thread.id]: history } })),
  load: async (threadId) => {
    const history = await estate.invoke('threads.history', { id: threadId });
    set((s) => ({ histories: { ...s.histories, [threadId]: history } }));
  },
}));

/** A thread's summary, if it has anything in it. */
export const selectThread =
  (threadId: string | null) =>
  (s: ThreadsState): ThreadSummary | undefined =>
    threadId ? s.threads.find((t) => t.thread.id === threadId) : undefined;
