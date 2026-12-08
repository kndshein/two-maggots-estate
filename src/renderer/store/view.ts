// What the main area shows besides a chat, and which add dialog is open. Kept
// here rather than in the sidebar so the command palette can open them too.

import { create } from 'zustand';

export type Panel = 'needs-you' | 'time' | 'settings';

interface ViewState {
  /** A panel showing in place of the selected agent's chat, if any. */
  panel: Panel | null;
  /** The add-room dialog, or the add-agent form for a room. */
  adding: { kind: 'room' } | { kind: 'agent'; roomId: string } | null;
  palette: boolean;
  /** Rooms whose list of issues in flight and queue is folded away in the sidebar. */
  workFolded: Record<string, boolean>;
  show(panel: Panel | null): void;
  foldWork(roomId: string, folded: boolean): void;
  add(adding: ViewState['adding']): void;
  setPalette(open: boolean): void;
}

export const useView = create<ViewState>((set) => ({
  panel: null,
  adding: null,
  palette: false,
  workFolded: {},
  show: (panel) => set({ panel }),
  foldWork: (roomId, folded) => set((s) => ({ workFolded: { ...s.workFolded, [roomId]: folded } })),
  add: (adding) => set({ adding }),
  setPalette: (palette) => set({ palette }),
}));
