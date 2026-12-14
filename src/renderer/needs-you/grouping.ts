// Needs-you's boxes, one per room.

import type { Agent, NeedsYouItem } from '../../shared/models';
import { waitsIn } from '../../shared/models';

/**
 * The room whose box an item goes in: the rooms a room page lists it under (its agent's,
 * a crew offer's, or what it waits on), the first of them for a question about several.
 */
export const groupRoom = (item: NeedsYouItem, agent: Agent | undefined): string | null =>
  agent?.roomId ?? (item.kind === 'crew' ? item.room.id : waitsIn(item)[0]) ?? null;

/** One box per room, its items as rows inside. Boxes come in the order of their first item. */
export function groupByRoom(
  items: NeedsYouItem[],
  roomOf: (item: NeedsYouItem) => string | null,
): { roomId: string | null; items: NeedsYouItem[] }[] {
  const groups = new Map<string | null, NeedsYouItem[]>();
  for (const i of items) {
    const id = roomOf(i);
    groups.set(id, [...(groups.get(id) ?? []), i]);
  }
  return [...groups].map(([roomId, list]) => ({ roomId, items: list }));
}
