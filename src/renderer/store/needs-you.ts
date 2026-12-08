import { create } from 'zustand';
import type { NeedsYouItem } from '../../shared/models';

interface NeedsYouState {
  items: NeedsYouItem[];
  setItems(items: NeedsYouItem[]): void;
}

export const useNeedsYou = create<NeedsYouState>((set) => ({
  items: [],
  setItems: (items) => set({ items }),
}));

/** Items that block an agent until the person acts: prompts and questions. */
export function isBlocking(item: NeedsYouItem): boolean {
  return item.kind === 'permission' || item.kind === 'question';
}
