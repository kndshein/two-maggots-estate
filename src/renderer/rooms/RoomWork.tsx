// A room's issues in flight against its limit, as a badge on its sign in the
// sidebar. Acting on them (Start anyway, reordering, Stop counting) goes through
// the Majordomo until the room pages exist; Start and Later are in Needs you.

import type { RoomLoad } from '../../shared/models';
import { useRooms } from '../store/rooms';

/** Like "2/2 · 1 queued", or "3/2" over a lowered limit. Null when there's nothing to show. */
export function loadText(load: RoomLoad): string | null {
  const queued = load.queue.length ? `${load.queue.length} queued` : null;
  // No limit: only what waits (work queued before the limit was lifted).
  if (load.limit === null) return queued;
  if (!load.inFlight.length && !queued) return null;
  const count = `${load.inFlight.length}/${load.limit}`;
  return queued ? `${count} · ${queued}` : count;
}

/** The tooltip: what's in flight and what's queued, by issue. */
function loadTitle(load: RoomLoad): string {
  const lines = ['Issues in flight / this room’s limit'];
  if (load.inFlight.length) lines.push(`In flight: ${load.inFlight.map((f) => f.issue.id).join(', ')}`);
  if (load.queue.length) lines.push(`Queued: ${load.queue.map((q) => q.args.issue.id).join(', ')}`);
  return lines.join('\n');
}

export function RoomCount({ roomId }: { roomId: string }) {
  const load = useRooms((s) => s.load[roomId]);
  const text = load && loadText(load);
  if (!load || !text) return null;
  const over = load.limit !== null && load.inFlight.length > load.limit;
  return (
    <span className={`room-load ${load.full ? 'full' : ''} ${over ? 'over' : ''}`} title={loadTitle(load)}>
      {text}
    </span>
  );
}
