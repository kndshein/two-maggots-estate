// ME-153: from v0.15.0 an agent waiting on work it ran in the background
// counted as working, and a dev server it left running was such work, so
// the time it sat with only a server up was counted. This works out that time
// after the fact, from the app's messages and the end of each background run
// (found in Claude Code's session logs). The report and the fix both use it, so
// what Papa confirms is what gets taken off.

import type { DayTime } from '../../shared/models';
import { byDay, totalMs, type Span } from './spans';

export interface BackgroundRun {
  /** Claude Code's task id. */
  id: string;
  agentId: string;
  tool: string;
  command: string;
  description: string;
  start: number;
  /** Null: no end was found, so it's taken as running to the end of the time looked at. */
  end: number | null;
}

export interface WorkerMessage {
  agentId: string;
  at: number;
  /** The message body's type: 'turn_end' and 'error' end a turn. */
  type: string;
}

export interface WorkerIssue {
  workerAgentId: string;
  /** Null for a task with no issue: from then the worker's time counted for none. */
  issueId: string | null;
  createdAt: number;
}

export interface Inputs {
  runs: BackgroundRun[];
  /** Workers' messages only: the time keeper never counted the majordomo's waits. */
  messages: WorkerMessage[];
  delegations: WorkerIssue[];
  /** Moments Papa wrote in each worker's own chat: a stretch with one in it is flagged. */
  personAt: Map<string, number[]>;
  /** Each issue's stored activity, as the time keeper saved it. */
  counted: Map<string, Span[]>;
  /** The ids of the runs that were servers. */
  servers: ReadonlySet<string>;
  /** The time looked at. */
  from: number;
  to: number;
}

export interface Removal {
  issueId: string;
  agentId: string;
  span: Span;
  /** The server runs up for all of it. */
  runIds: string[];
  /** Papa wrote in the agent's chat during it, so some of it may have been them. */
  personActive: boolean;
}

/** Overlapping or touching spans as one; empty ones dropped. */
export function union(spans: readonly Span[]): Span[] {
  const sorted = spans.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function intersect(a: readonly Span[], b: readonly Span[]): Span[] {
  const x = union(a);
  const y = union(b);
  const out: Span[] = [];
  for (let i = 0, j = 0, p = x[0], q = y[0]; p && q; p = x[i], q = y[j]) {
    const s = Math.max(p[0], q[0]);
    const e = Math.min(p[1], q[1]);
    if (e > s) out.push([s, e]);
    if (p[1] < q[1]) i++;
    else j++;
  }
  return out;
}

/** `a` with `b` taken out. Zero-length spans in `a` (moments) stay unless strictly inside `b`. */
export function subtract(a: readonly Span[], b: readonly Span[]): Span[] {
  const cut = union(b);
  const out: Span[] = [];
  for (const [s0, e0] of a) {
    if (e0 <= s0) {
      if (!cut.some(([s, e]) => s0 > s && s0 < e)) out.push([s0, e0]);
      continue;
    }
    let s = s0;
    for (const [cs, ce] of cut) {
      if (ce <= s || cs >= e0) continue;
      if (cs > s) out.push([s, cs]);
      s = Math.max(s, ce);
      if (s >= e0) break;
    }
    if (s < e0) out.push([s, e0]);
  }
  return out;
}

/** The issue the worker was on at `at`: its latest delegation started at or before, as the time keeper took it. */
function issueAt(delegations: readonly WorkerIssue[], at: number): string | null {
  let issue: string | null = null;
  for (const d of delegations) if (d.createdAt <= at) issue = d.issueId;
  return issue;
}

/** Splits `spans` by which issue the worker was on; time on no issue is left out. */
function byIssue(spans: readonly Span[], delegations: readonly WorkerIssue[]): Array<[string, Span]> {
  const out: Array<[string, Span]> = [];
  for (const [s, e] of spans) {
    delegations.forEach((d, i) => {
      const from = Math.max(s, d.createdAt);
      const to = Math.min(e, delegations[i + 1]?.createdAt ?? Infinity);
      if (d.issueId && to > from) out.push([d.issueId, [from, to]]);
    });
  }
  return out;
}

/** The time keeper merges activity this close into one row (JOIN_MS in db/index.ts). */
const JOIN_MS = 60_000;

/**
 * How far the saved activity runs on unbroken from `at`. A worker's wait was
 * saved as one row carried on from its turn, so this is where its counting
 * stopped: when its background work ended or the app closed, which the logs
 * don't always show.
 */
function countedUntil(rows: readonly Span[], at: number): number {
  const chain = union(rows.map(([s, e]): Span => [s, e + JOIN_MS])).find(([s, e]) => s <= at && e >= at);
  return chain ? Math.max(at, chain[1] - JOIN_MS) : at;
}

/**
 * The time counted only because a server was up: per worker, the gaps
 * between a turn's end and its next message (when it sat waiting on its
 * background work) during which every run still going was a server, cut
 * to where the saved time for that wait ends. Time another worker on the
 * same issue was working stays, as the time keeper counted overlaps once.
 */
export function serverOnlyTime(input: Inputs): Removal[] {
  const { from, to } = input;
  const byAgent = new Map<string, WorkerMessage[]>();
  for (const m of input.messages) {
    if (!byAgent.has(m.agentId)) byAgent.set(m.agentId, []);
    byAgent.get(m.agentId)!.push(m);
  }

  const ends = new Map<string, number>(); // run -> end, found or worked out
  const kept = new Map<string, Span[]>(); // issue -> time workers were counted for something else
  const candidates: Array<{ issueId: string; agentId: string; span: Span }> = [];
  for (const [agentId, msgs] of byAgent) {
    msgs.sort((a, b) => a.at - b.at);
    const delegations = input.delegations
      .filter((d) => d.workerAgentId === agentId)
      .sort((a, b) => a.createdAt - b.createdAt);
    const waits: Span[] = [];
    const turns: Span[] = [];
    let turnStart: number | null = null;
    for (const [i, m] of msgs.entries()) {
      const ending = m.type === 'turn_end' || m.type === 'error';
      if (!ending) {
        turnStart ??= m.at;
        continue;
      }
      if (turnStart !== null) turns.push([turnStart, m.at]);
      turnStart = null;
      const next = msgs.slice(i + 1).find((n) => n.type !== 'turn_end' && n.type !== 'error');
      waits.push([m.at, next?.at ?? to]);
    }
    if (turnStart !== null) turns.push([turnStart, to]);

    // A turn end the saved time stops at (with time to spare before the next
    // message) had nothing left running: every run started before it had ended.
    const quiet = waits
      .filter(([t, next]) => next - t > 2 * JOIN_MS)
      .map(([t]) => t)
      .filter((t) => {
        const issue = issueAt(delegations, t);
        return issue !== null && countedUntil(input.counted.get(issue) ?? [], t) < t + JOIN_MS;
      });
    const runs = input.runs.filter((r) => r.agentId === agentId);
    for (const r of runs) ends.set(r.id, r.end ?? quiet.find((t) => t >= r.start) ?? to);
    const spanOf = (r: BackgroundRun): Span => [r.start, ends.get(r.id)!];
    const serving = union(runs.filter((r) => input.servers.has(r.id)).map(spanOf));
    const other = union(runs.filter((r) => !input.servers.has(r.id)).map(spanOf));
    const window: Span[] = [[from, to]];
    const serverOnly = intersect(subtract(intersect(waits, serving), other), window);
    const busy = intersect([...turns, ...intersect(waits, other)], window);

    for (const [issueId, span] of byIssue(busy, delegations)) {
      if (!kept.has(issueId)) kept.set(issueId, []);
      kept.get(issueId)!.push(span);
    }
    for (const [issueId, [s, e]] of byIssue(serverOnly, delegations)) {
      const until = Math.min(e, countedUntil(input.counted.get(issueId) ?? [], s));
      if (until > s) candidates.push({ issueId, agentId, span: [s, until] });
    }
  }

  const out: Removal[] = [];
  for (const c of candidates) {
    for (const span of subtract([c.span], kept.get(c.issueId) ?? [])) {
      const runIds = input.runs
        .filter((r) => r.agentId === c.agentId && input.servers.has(r.id))
        .filter((r) => r.start <= span[0] && ends.get(r.id)! >= span[1])
        .map((r) => r.id);
      out.push({
        issueId: c.issueId,
        agentId: c.agentId,
        span,
        runIds,
        personActive: (input.personAt.get(c.agentId) ?? []).some((at) => at >= span[0] && at <= span[1]),
      });
    }
  }
  return out.sort((a, b) => a.span[0] - b.span[0]);
}

/** One issue's stored time, open (entryId null) or already logged as an entry. */
export interface StoredGroup {
  issueId: string;
  entryId: string | null;
  rows: Array<{ id: number; span: Span }>;
  adjustMs: number;
  /** The days the entry logged; null while open. */
  logged: DayTime[] | null;
}

export interface GroupFix {
  group: StoredGroup;
  /** Each activity row's spans after the fix: none (delete), one, or several (split). */
  rows: Array<{ id: number; spans: Span[] }>;
  before: DayTime[];
  after: DayTime[];
  /** For an entry, the days it logged less what came off each; null while open. */
  logged: DayTime[] | null;
  /** Time as the app counts it (gaps of up to 10 minutes joined), before less after. */
  removedMs: number;
}

const round = (h: number) => Math.round(h * 100) / 100;

/** What taking `removals` off the stored time does to each group it touches. */
export function fixGroups(
  groups: readonly StoredGroup[],
  removals: readonly Removal[],
  now: number,
): GroupFix[] {
  const out: GroupFix[] = [];
  for (const group of groups) {
    const cut = union(removals.filter((r) => r.issueId === group.issueId).map((r) => r.span));
    const spans = group.rows.map((r) => r.span);
    const trimmed = group.rows.map((r) => ({ id: r.id, spans: subtract([r.span], cut) }));
    const removedMs = totalMs(spans) - totalMs(trimmed.flatMap((r) => r.spans));
    if (removedMs <= 0) continue;
    const before = byDay(spans, group.adjustMs, now);
    const after = byDay(
      trimmed.flatMap((r) => r.spans),
      group.adjustMs,
      now,
    );
    let logged: DayTime[] | null = null;
    if (group.logged) {
      const delta = new Map(before.map((d) => [d.date, d.hours]));
      for (const d of after) delta.set(d.date, (delta.get(d.date) ?? 0) - d.hours);
      logged = group.logged
        .map((d) => ({
          date: d.date,
          hours: round(Math.max(0, d.hours - Math.max(0, delta.get(d.date) ?? 0))),
        }))
        .filter((d) => d.hours > 0);
    }
    out.push({ group, rows: trimmed, before, after, logged, removedMs });
  }
  return out;
}
