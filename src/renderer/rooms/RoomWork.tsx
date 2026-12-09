// A room's issues in flight (planned or worked on, and plans with no issue yet)
// against its limit, as a badge on its sign in the sidebar. Acting on them
// (starting queued work, reordering, Stop counting) goes through the Majordomo
// until the room pages exist; Done is in the Time tab.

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

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);

/**
 * The tooltip: what's in flight and what's queued, by issue. "(plan)": only
 * planned so far, or a queued plan. A plan with no issue gets a line of its own,
 * named by its task.
 */
export function loadTitle(load: RoomLoad): string {
  const lines = ['Issues in flight / this room’s limit'];
  const issues = load.inFlight.flatMap((f) => (f.issue ? [`${f.issue.id}${f.worked ? '' : ' (plan)'}`] : []));
  if (issues.length) lines.push(`In flight: ${issues.join(', ')}`);
  for (const f of load.inFlight) if (!f.issue) lines.push(`Plan with no issue: “${clip(f.task, 60)}”`);
  const queued = load.queue.map((q) => {
    if (!q.args.issue) return 'a plan with no issue';
    const plan = q.args.tool === 'plan' || q.args.phase === 'plan';
    return `${q.args.issue.id}${plan ? ' (plan)' : ''}`;
  });
  if (queued.length) lines.push(`Queued: ${queued.join(', ')}`);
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
