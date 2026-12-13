import { create } from 'zustand';
import { estate } from '../estate';
import { useDrafts } from './drafts';
import { isBlocking, waitsIn, type AskedDecision, type NeedsYouItem } from '../../shared/models';

export { isBlocking };

type Asked = AskedDecision;
/** As many as needsYou.decisions takes at once. */
const LOOKUP_BATCH = 500;

interface NeedsYouState {
  items: NeedsYouItem[];
  /** Everything open: answers half-typed to decisions not among them are dropped. */
  setItems(items: NeedsYouItem[]): void;
  /** Decisions looked up by id, open or closed (null: no such decision). */
  asked: Record<string, Asked | null>;
  /** Fetches the decisions not looked up yet. */
  lookUp(ids: string[]): void;
}

export const useNeedsYou = create<NeedsYouState>((set, get) => ({
  items: [],
  asked: {},
  lookUp: (ids) => {
    const missing = [...new Set(ids)].filter((id) => !(id in get().asked));
    if (!missing.length) return;
    // Marked first, so a re-render doesn't ask again while this one's out.
    set((s) => ({ asked: { ...s.asked, ...Object.fromEntries(missing.map((id) => [id, null])) } }));
    for (let i = 0; i < missing.length; i += LOOKUP_BATCH)
      void estate.invoke('needsYou.decisions', { ids: missing.slice(i, i + LOOKUP_BATCH) }).then(
        (found) => set((s) => ({ asked: { ...s.asked, ...found } })),
        // Left as not found: asking again on every render would never stop if it keeps failing.
        () => undefined,
      );
  },
  setItems: (items) => {
    set({ items });
    useDrafts.getState().keepDecisions(items.flatMap((i) => (i.kind === 'decision' ? [i.id] : [])));
  },
}));

/** Whether anything open waits on the person in the room: a decision they haven't answered, or a question about it. */
export function useWaitsIn(roomId: string): boolean {
  return useNeedsYou((s) => s.items.some((i) => waitsOnPerson(i).includes(roomId)));
}

/** Whether the agent waits on the person: a permission prompt of theirs, or an item that blocks it. */
export function agentNeedsYou(
  agentId: string,
  permissions: Record<string, unknown[]>,
  items: NeedsYouItem[],
): boolean {
  return (permissions[agentId]?.length ?? 0) > 0 || items.some((i) => i.agentId === agentId && isBlocking(i));
}

/** A decision the person has answered: it stays open until the majordomo acts on the answer. */
export function awaitsMajordomo(item: NeedsYouItem): boolean {
  return item.kind === 'decision' && Boolean(item.answeredAt);
}

/** The rooms an item waits on the person in: as waitsIn, less decisions they've answered, which wait on the majordomo now. */
export const waitsOnPerson = (item: NeedsYouItem): string[] => (awaitsMajordomo(item) ? [] : waitsIn(item));
