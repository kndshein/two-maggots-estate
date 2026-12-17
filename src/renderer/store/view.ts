// What the main area shows besides a chat, and which add dialog is open. Kept
// here rather than in the sidebar so the command palette can open them too.

import { create } from 'zustand';
import type { Panel } from '../../shared/models';

interface ViewState {
  /** A panel showing in place of the selected agent's chat, if any. */
  panel: Panel | null;
  /** The room whose page shows, with the 'room' panel. */
  roomId: string | null;
  /** The thread whose whole history shows, with the 'thread' panel. */
  threadId: string | null;
  /** The add-room dialog, or the add-agent form for a room. */
  adding: { kind: 'room' } | { kind: 'agent'; roomId: string } | null;
  palette: boolean;
  /** What the palette opens with typed in (a card's "Time UAT" with no issue opens it at the UAT commands). */
  paletteQuery: string;
  /** The sidebar collapsed to its strip (Ctrl+B). */
  collapsed: boolean;
  /** A message the chat scrolls to as it shows (from a room's page), then clears. */
  focusMessage: string | null;
  setFocusMessage(id: string | null): void;
  show(panel: Exclude<Panel, 'room' | 'thread'> | null): void;
  showRoom(roomId: string): void;
  /** Opens a thread's history, scrolled to `focusMessage` if given. */
  showThread(threadId: string, focusMessage?: string): void;
  add(adding: ViewState['adding']): void;
  setPalette(open: boolean, query?: string): void;
  setCollapsed(collapsed: boolean): void;
}

export const useView = create<ViewState>((set) => ({
  panel: null,
  roomId: null,
  threadId: null,
  adding: null,
  palette: false,
  paletteQuery: '',
  collapsed: false,
  focusMessage: null,
  setFocusMessage: (focusMessage) => set({ focusMessage }),
  show: (panel) => set({ panel, roomId: null, threadId: null }),
  showRoom: (roomId) => set({ panel: 'room', roomId, threadId: null }),
  showThread: (threadId, focusMessage) =>
    set({ panel: 'thread', threadId, roomId: null, ...(focusMessage ? { focusMessage } : {}) }),
  add: (adding) => set({ adding }),
  setPalette: (palette, paletteQuery = '') => set({ palette, paletteQuery }),
  setCollapsed: (collapsed) => set({ collapsed }),
}));
