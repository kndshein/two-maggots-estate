// Half-typed messages, per chat, so switching agents (or restarting) doesn't
// lose them. Kept in this window's local storage: they never leave the PC.

import { create } from 'zustand';

const KEY = 'estate.drafts';

function load(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * Where a Needs-you card's half-typed reply is kept, beside the chats' drafts
 * (named from when only decisions had one). `part`: another box on it (a
 * form's later questions), dropped along with the card.
 */
const CARD = 'decision:';
export const cardDraftKey = (id: string, part?: number) =>
  `${CARD}${id}${part === undefined ? '' : `#${part}`}`;
/** The card a key is for (ids are UUIDs: no '#'). */
const cardOf = (key: string) => key.slice(CARD.length).split('#')[0]!;

/** Where a thread's half-typed reply is kept (ThreadView's box). */
const THREAD = 'thread:';
export const threadDraftKey = (threadId: string) => `${THREAD}${threadId}`;

function save(drafts: Record<string, string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(drafts));
  } catch {
    // Storage full or unavailable: the draft still lives until the window closes.
  }
}

interface DraftState {
  /** By agent id, cardDraftKey or threadDraftKey. */
  drafts: Record<string, string>;
  setDraft(key: string, text: string): void;
  /** Drops the half-typed replies to cards no longer open. */
  keepCards(openIds: Iterable<string>): void;
  /** Drops the half-typed replies to threads gone (merged into another, or emptied). */
  keepThreads(threadIds: Iterable<string>): void;
}

export const useDrafts = create<DraftState>((set) => ({
  drafts: load(),
  setDraft: (key, text) =>
    set((s) => {
      const drafts = { ...s.drafts };
      if (text) drafts[key] = text;
      else delete drafts[key];
      save(drafts);
      return { drafts };
    }),
  keepCards: (openIds) =>
    set((s) => {
      const open = new Set(openIds);
      const closed = Object.keys(s.drafts).filter((k) => k.startsWith(CARD) && !open.has(cardOf(k)));
      if (!closed.length) return s;
      const drafts = { ...s.drafts };
      for (const k of closed) delete drafts[k];
      save(drafts);
      return { drafts };
    }),
  keepThreads: (threadIds) =>
    set((s) => {
      const kept = new Set([...threadIds].map(threadDraftKey));
      const gone = Object.keys(s.drafts).filter((k) => k.startsWith(THREAD) && !kept.has(k));
      if (!gone.length) return s;
      const drafts = { ...s.drafts };
      for (const k of gone) delete drafts[k];
      save(drafts);
      return { drafts };
    }),
}));
