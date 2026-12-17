// The threads (ME-224) as the window has them: every summary and what Needs-you
// shows, both from the threads-changed event, and the histories opened so far.

import { create } from 'zustand';
import { estate } from '../estate';
import { attempt } from './app';
import { draftThread, putAnswerBack, threadDraftKey, useDrafts } from './drafts';
import { useView } from './view';
import type { Ask, NeedsYouRow, ThreadHistory, ThreadSummary } from '../../shared/threads';
import type { QueuedMessage } from '../../shared/models';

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
  /**
   * Fetches a thread's history (again, after threads-changed, for one that
   * shows). One merged into its issue's thread meanwhile is that one now: the
   * view goes there, with what was typed in its box; one that's gone closes.
   */
  load(threadId: string): Promise<void>;
  /** Sends the thread's draft, which goes as it's sent (and comes back if it couldn't go). */
  reply(threadId: string): Promise<void>;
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
    const now = history?.thread.id;
    set((s) => {
      const { [threadId]: _was, ...histories } = s.histories;
      return { histories: history ? { ...histories, [history.thread.id]: history } : histories };
    });
    if (now === threadId) return;
    const view = useView.getState();
    if (view.panel !== 'thread' || view.threadId !== threadId) return;
    if (now) {
      moveDraft(threadDraftKey(threadId), threadDraftKey(now));
      view.showThread(now);
    } else view.show('needs-you');
  },
  reply: async (threadId) => {
    const key = threadDraftKey(threadId);
    const { drafts, setDraft } = useDrafts.getState();
    const text = drafts[key]?.trim();
    if (!text) return;
    setDraft(key, '');
    const sent = await attempt(async () => {
      await estate.invoke('threads.reply', { id: threadId, text });
      return true;
    });
    // It didn't go: put the text back, unless something new was typed meanwhile.
    if (!sent) setDraft(key, useDrafts.getState().drafts[key] || text);
  },
}));

/**
 * Takes the person's message back from the majordomo's queue, to edit, into
 * the box it was written in, before what's there: an answer's into its ask's
 * form while the ask is open (`ask`, so it still goes as the answer), a thread
 * reply's into its thread's, else the majordomo's own. Shows that box: true
 * when it's the majordomo's, which the chat then focuses.
 */
export async function takeBack(majordomoId: string, q: QueuedMessage, ask?: Ask): Promise<boolean> {
  const text = await estate.invoke('agents.unqueue', { id: majordomoId, queuedId: q.id });
  const answers = q.answering && ask?.id === q.answering;
  if (answers) putAnswerBack(ask, text);
  else {
    const key = q.inThread ? threadDraftKey(q.inThread) : majordomoId;
    const { drafts, setDraft } = useDrafts.getState();
    setDraft(key, drafts[key] ? `${text}\n${drafts[key]}` : text);
  }
  const view = useView.getState();
  if (answers) view.show('needs-you');
  else if (q.inThread) {
    if (view.panel !== 'thread' || view.threadId !== q.inThread) view.showThread(q.inThread);
  } else return true;
  return false;
}

/** What was typed in one box, added to what's in another (a merged thread's into the thread it went into). */
function moveDraft(from: string, to: string): void {
  const { drafts, setDraft } = useDrafts.getState();
  const moved = drafts[from]?.trim();
  if (!moved) return;
  const there = drafts[to]?.trim();
  setDraft(to, there ? `${there}\n\n${moved}` : moved);
  setDraft(from, '');
}

/** By thread id, how many loads were asked for, so only the latest one's answer is kept. */
const loads: Record<string, number> = {};

// Only once a list comes (the empty one before then isn't "no threads"). The
// one showing is load's to follow.
useThreads.subscribe((s, prev) => {
  if (s.threads === prev.threads) return;
  const listed = new Set(s.threads.map((t) => t.thread.id));
  const showing = useView.getState().threadId;
  for (const key of Object.keys(useDrafts.getState().drafts)) {
    const id = draftThread(key);
    if (id && id !== showing && !listed.has(id)) void followDraft(id);
  }
});

/**
 * A draft in a thread not listed, which may be one with nothing in it yet,
 * one merged into its issue's (its draft goes there) or one gone (it's
 * dropped). Main knows which, by its id, across restarts too.
 */
async function followDraft(threadId: string): Promise<void> {
  // Main didn't answer: the draft waits for the next change.
  const history = await estate.invoke('threads.history', { id: threadId }).catch(() => undefined);
  if (history === undefined) return;
  const key = threadDraftKey(threadId);
  if (!history) useDrafts.getState().setDraft(key, '');
  else if (history.thread.id !== threadId) moveDraft(key, threadDraftKey(history.thread.id));
}

/** A thread's summary, if it has anything in it. */
export const selectThread =
  (threadId: string | null) =>
  (s: ThreadsState): ThreadSummary | undefined =>
    threadId ? s.threads.find((t) => t.thread.id === threadId) : undefined;
