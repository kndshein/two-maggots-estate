// A room's issues in flight (planned or worked on, and plans with no issue yet)
// against its limit, as a line on its card in the sidebar. Acting on them
// (starting queued work, reordering, Done, Stop counting) is on the room's
// page (RoomPage), or through the majordomo.

import type { RoomLoad } from '../../shared/models';
import type { Thread, ThreadSummary } from '../../shared/threads';
import { summaryLine } from '../chat/report';

/**
 * The thread a plan with no issue (in flight or queued) is about, by its short
 * title (ME-201). Read as an optional `threadId` until InFlightIssue and
 * QueuedWork carry one (ME-224's integration: nothing links a plan's draft to
 * its thread yet).
 */
export function planThread(x: object, threads: readonly ThreadSummary[]): Thread | undefined {
  const id = 'threadId' in x && typeof x.threadId === 'string' ? x.threadId : null;
  return id ? threads.find((t) => t.thread.id === id)?.thread : undefined;
}

/** Like "2/2 · 1 queued", or "3/2" over a lowered limit. Null when there's nothing to show. */
export function loadText(load: RoomLoad): string | null {
  const queued = load.queue.length ? `${load.queue.length} queued` : null;
  // No limit: only what waits (work queued before the limit was lifted).
  if (load.limit === null) return queued;
  if (!load.inFlight.length && !queued) return null;
  const count = `${load.inFlight.length}/${load.limit}`;
  return queued ? `${count} · ${queued}` : count;
}

/**
 * The tooltip: what's in flight and what's queued, by issue. "(plan)": only
 * planned so far, or a queued plan. A plan with no issue gets a line of its own,
 * named by its thread, or its task's first line with none (as on the room's page).
 */
export function loadTitle(load: RoomLoad, threads: readonly ThreadSummary[]): string {
  const lines = ['Issues in flight / this room’s limit'];
  const issues = load.inFlight.flatMap((f) => (f.issue ? [`${f.issue.id}${f.worked ? '' : ' (plan)'}`] : []));
  if (issues.length) lines.push(`In flight: ${issues.join(', ')}`);
  for (const f of load.inFlight)
    if (!f.issue)
      lines.push(`Plan with no issue: “${planThread(f, threads)?.title ?? summaryLine(f.task, 60)}”`);
  const queued = load.queue.map((q) => {
    if (!q.args.issue) {
      const thread = planThread(q, threads);
      return thread ? `a plan with no issue (“${thread.title}”)` : 'a plan with no issue';
    }
    const plan = q.args.tool === 'plan' || q.args.phase === 'plan';
    return `${q.args.issue.id}${plan ? ' (plan)' : ''}`;
  });
  if (queued.length) lines.push(`Queued: ${queued.join(', ')}`);
  return lines.join('\n');
}
