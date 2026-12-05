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

interface DraftState {
  drafts: Record<string, string>;
  setDraft(agentId: string, text: string): void;
}

export const useDrafts = create<DraftState>((set) => ({
  drafts: load(),
  setDraft: (agentId, text) =>
    set((s) => {
      const drafts = { ...s.drafts };
      if (text) drafts[agentId] = text;
      else delete drafts[agentId];
      try {
        localStorage.setItem(KEY, JSON.stringify(drafts));
      } catch {
        // Storage full or unavailable: the draft still lives until the window closes.
      }
      return { drafts };
    }),
}));
