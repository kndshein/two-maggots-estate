import { create } from 'zustand';
import { estate } from '../estate';
import { useDrafts } from './drafts';
import {
  isBlocking,
  waitsIn,
  waitsOnPerson,
  type AskedDecision,
  type NeedsYouItem,
} from '../../shared/models';

export { isBlocking };

type Asked = AskedDecision;
export type DecisionItem = NeedsYouItem & { kind: 'decision' };
/** As many as needsYou.decisions takes at once. */
const LOOKUP_BATCH = 500;

interface NeedsYouState {
  /** What waits on the person now, oldest first. */
  items: NeedsYouItem[];
  /** By id, every open decision: an answered one being seen to isn't in `items`. */
  openDecisions: ReadonlyMap<string, DecisionItem>;
  /** The ids of all that's open, in `items` or not (a reply to it is queued, say). */
  openCards: ReadonlySet<string>;
  /** Everything open: replies half-typed to cards not among them are dropped. */
  setItems(items: NeedsYouItem[]): void;
  /** Decisions looked up by id, open or closed (null: no such decision). */
  asked: Record<string, Asked | null>;
  /** Fetches the decisions not looked up yet. */
  lookUp(ids: string[]): void;
}

export const useNeedsYou = create<NeedsYouState>((set, get) => ({
  items: [],
  openDecisions: new Map(),
  openCards: new Set(),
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
    const openDecisions = new Map(
      items.flatMap((i) => (i.kind === 'decision' ? [[i.id, i as DecisionItem] as const] : [])),
    );
    const openCards = new Set(items.map((i) => i.id));
    set({ items: items.filter(waitsOnPerson), openDecisions, openCards });
    useDrafts.getState().keepCards(openCards);
  },
}));

/** Whether a decision or question about the room waits on the person. */
export function useWaitsIn(roomId: string): boolean {
  return useNeedsYou((s) => s.items.some((i) => waitsIn(i).includes(roomId)));
}

/** Whether the agent waits on the person: a permission prompt of theirs, or an item that blocks it. */
export function agentNeedsYou(
  agentId: string,
  permissions: Record<string, unknown[]>,
  items: NeedsYouItem[],
): boolean {
  return (permissions[agentId]?.length ?? 0) > 0 || items.some((i) => i.agentId === agentId && isBlocking(i));
}
