import { create } from 'zustand';
import type { NeedsYouItem } from '../../shared/models';

interface NeedsYouState {
  items: NeedsYouItem[];
  /** The Needs-you panel is showing in place of a chat. */
  open: boolean;
  setItems(items: NeedsYouItem[]): void;
  setOpen(open: boolean): void;
}

export const useNeedsYou = create<NeedsYouState>((set) => ({
  items: [],
  open: false,
  setItems: (items) => set({ items }),
  setOpen: (open) => set({ open }),
}));

/** Items that block an agent until the person acts: prompts and questions. */
export function isBlocking(item: NeedsYouItem): boolean {
  return item.kind === 'permission' || item.kind === 'question';
}
