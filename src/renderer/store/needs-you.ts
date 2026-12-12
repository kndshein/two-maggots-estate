import { create } from 'zustand';
import { waitsIn, type NeedsYouItem } from '../../shared/models';

interface NeedsYouState {
  items: NeedsYouItem[];
  setItems(items: NeedsYouItem[]): void;
}

export const useNeedsYou = create<NeedsYouState>((set) => ({
  items: [],
  setItems: (items) => set({ items }),
}));

/** Whether anything open waits on the person in the room: a decision, or a question about it. */
export function useWaitsIn(roomId: string): boolean {
  return useNeedsYou((s) => s.items.some((i) => waitsIn(i).includes(roomId)));
}

/** Items that block an agent until the person acts: prompts and questions. */
export function isBlocking(item: NeedsYouItem): boolean {
  return item.kind === 'permission' || item.kind === 'question';
}
