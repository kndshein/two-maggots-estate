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

/** Where a Needs-you decision's half-typed answer is kept, beside the chats' drafts. */
const DECISION = 'decision:';
export const decisionDraftKey = (id: string) => `${DECISION}${id}`;

function save(drafts: Record<string, string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(drafts));
  } catch {
    // Storage full or unavailable: the draft still lives until the window closes.
  }
}

interface DraftState {
  /** By agent id, or decisionDraftKey. */
  drafts: Record<string, string>;
  setDraft(key: string, text: string): void;
  /** Drops the half-typed answers to decisions no longer open. */
  keepDecisions(openIds: string[]): void;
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
  keepDecisions: (openIds) =>
    set((s) => {
      const open = new Set(openIds.map(decisionDraftKey));
      const closed = Object.keys(s.drafts).filter((k) => k.startsWith(DECISION) && !open.has(k));
      if (!closed.length) return s;
      const drafts = { ...s.drafts };
      for (const k of closed) delete drafts[k];
      save(drafts);
      return { drafts };
    }),
}));
