// Time per Linear issue, for Harvest. Harvest runs one timer at a time, so
// agents' time is logged afterwards as finished entries instead.
//
// Different issues worked on at the same time each get their full time (the
// person's choice). Work on the same issue that overlaps counts once: it's one
// stretch of work on that issue, whether the overlap is within one report or
// with time already reported.

import type { Delegation, IssueRef } from '../../shared/models';

/** Harvest stores hundredths of an hour; anything shorter isn't worth an entry. */
const MIN_HOURS = 0.01;

export interface IssueTime {
  issue: IssueRef;
  hours: number;
  delegationIds: string[];
}

type Span = [number, number];

const spanOf = (d: Delegation): Span | null =>
  d.startedAt === null || d.finishedAt === null ? null : [d.startedAt, Math.max(d.startedAt, d.finishedAt)];

/**
 * Hours to log per issue for `ended` (not yet reported), leaving out any time
 * that overlaps `reported` work on the same issue.
 */
export function hoursByIssue(ended: Delegation[], reported: Delegation[] = []): IssueTime[] {
  const byIssue = new Map<string, { issue: IssueRef; spans: Span[]; ids: string[] }>();
  for (const d of ended) {
    const span = spanOf(d);
    if (!d.issue || !span || d.timeReported) continue;
    const entry = byIssue.get(d.issue.id) ?? { issue: d.issue, spans: [], ids: [] };
    entry.spans.push(span);
    entry.ids.push(d.id);
    byIssue.set(d.issue.id, entry);
  }
  const out: IssueTime[] = [];
  for (const [id, { issue, spans, ids }] of byIssue) {
    const before = reported
      .filter((d) => d.issue?.id === id && d.timeReported)
      .map(spanOf)
      .filter((s): s is Span => s !== null);
    const ms = unionMs([...before, ...spans]) - unionMs(before);
    if (ms <= 0) {
      out.push({ issue, hours: 0, delegationIds: ids });
      continue;
    }
    const hours = Math.round((ms / 3_600_000) * 100) / 100;
    out.push({ issue, hours: Math.max(hours, MIN_HOURS), delegationIds: ids });
  }
  return out;
}

/** Total length of the spans, with overlaps counted once. */
function unionMs(spans: Span[]): number {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = -Infinity;
  for (const [s, e] of sorted) {
    if (e <= end) continue;
    total += e - Math.max(s, end);
    end = e;
  }
  return total;
}
