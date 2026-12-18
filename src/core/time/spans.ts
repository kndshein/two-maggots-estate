// How activity becomes time worked (the person's rules, ME-224 "model D").
//
// - Papa's own minutes (hands-on: in the app on an issue or a Business
//   Operations line, on the UAT timer, or away and counted) count as exactly
//   their spans, on what they were on. Inputs up to HANDS_ON_JOIN_MS apart
//   join on the page he's on (person-time.ts).
// - He's present from one input in the app to the next when they're at most
//   IDLE_MS apart, and over a gap he says he was at his desk for. Time after
//   his last input never counts as present. How far apart inputs are, for
//   both, is the time the app was open between them: with it closed he can't
//   have been in it. Nor is he present from when it starts until his first
//   input after.
// - A minute with agents running that isn't hands-on bills by agentOnlyMs:
//   in full while he's present, then a short tail after he leaves (unless he
//   says he was at his desk), then nothing. It's split evenly across the
//   issues with an agent running then. No agent running: nothing bills.
//   Present minutes on no issue (the estate's pages, a thread with no issue,
//   reading nothing claimed) are desk time too: Papa counts coordination as
//   part of the issues.
//   Each minute bills at most once, on its own day.
// - Agents' spans only say what was running: they never join across gaps.
//
// `stretches` and `byDay` are the rule before ME-224 (gaps of up to
// LEGACY_JOIN_MS joined), kept for the ME-153 server-time report only.

import type { DayTime } from '../../shared/models';
import { midnight } from '../../shared/days';

/** Two inputs at most this far apart join: he was present between them (Papa chose 30 minutes). */
export const IDLE_MS = 30 * 60_000;

/** How long agent-only time keeps billing after Papa's last input before a gap (see agentOnlyMs). */
export const TAIL_MS = 30 * 60_000;

/** The tail's shape: `fade` bills from 1 down to 0 over TAIL_MS; `flat` bills in full for TAIL_MS. */
export const TAIL_SHAPE: 'fade' | 'flat' = 'fade';

/**
 * Inputs at most this far apart count the time between them on the page he's
 * on. A longer gap, up to IDLE_MS, is desk time: present, not hands-on (Papa's
 * choice).
 */
export const HANDS_ON_JOIN_MS = 10 * 60_000;

/** The rule before ME-224: an agent's activity joined across gaps up to this. */
export const LEGACY_JOIN_MS = 10 * 60_000;

/** Activity this close after the last bit is stored as one span: fewer rows, the same time. */
export const JOIN_MS = 60_000;

export type Span = readonly [start: number, end: number];

/**
 * The rule before ME-224: spans joined across overlaps and gaps of at most
 * LEGACY_JOIN_MS, together with `exact` spans, which join nothing.
 */
export function stretches(spans: readonly Span[], exact: readonly Span[] = []): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s - last[1] <= LEGACY_JOIN_MS) last[1] = Math.max(last[1], e);
    else out.push([s, Math.max(s, e)]);
  }
  return exact.length ? union([...out, ...exact]) : out;
}

export function totalMs(spans: readonly Span[], exact: readonly Span[] = []): number {
  return lengthMs(stretches(spans, exact));
}

/** Local calendar day, as Harvest takes it (YYYY-MM-DD). */
export function dayOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight starting `date` (YYYY-MM-DD): dayOf's way back. */
export function dayStart(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
}

/**
 * Harvest stores hundredths of an hour. Halves go to the even hundredth:
 * time shared evenly lands on them (7.5 minutes is 0.125 h), and rounding
 * each line up would bill every one over.
 */
export const hours = (ms: number) => {
  const c = ms / 36_000;
  return (Math.abs(c % 1) === 0.5 ? 2 * Math.round(c / 2) : Math.round(c)) / 100;
};

/**
 * The rule before ME-224 (see stretches): time per local day. Manual adjustments
 * (`adjustMs`, net) go on the last day worked; taking off more than that day
 * had takes the rest from the days before it. Days that round to nothing are
 * left out.
 */
export function byDay(
  spans: readonly Span[],
  adjustMs: number,
  now: number,
  exact: readonly Span[] = [],
): DayTime[] {
  const ms = new Map<string, number>();
  const add = (date: string, v: number) => ms.set(date, (ms.get(date) ?? 0) + v);
  for (const [s, e] of stretches(spans, exact)) {
    for (let from = s; from < e;) {
      const to = Math.min(e, midnight(from, 1));
      add(dayOf(from), to - from);
      from = to;
    }
  }
  const days = [...ms.keys()].sort();
  if (adjustMs > 0) {
    // Added time with nothing tracked yet goes on today.
    add(days.at(-1) ?? dayOf(now), adjustMs);
  } else {
    let left = -adjustMs;
    for (const date of [...days].reverse()) {
      const take = Math.min(left, ms.get(date) ?? 0);
      add(date, -take);
      left -= take;
    }
  }
  return [...ms.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, hours: hours(v) }))
    .filter((d) => d.hours > 0);
}

/** The first `ms` of `spans` (in order, not overlapping). */
export function firstOf(spans: readonly Span[], ms: number): Span[] {
  const out: Span[] = [];
  let left = ms;
  for (const [s, e] of spans) {
    if (left <= 0) break;
    const to = Math.min(e, s + left);
    out.push([s, to]);
    left -= to - s;
  }
  return out;
}

/** The length of spans that don't overlap. */
export const lengthMs = (spans: readonly Span[]): number => spans.reduce((t, [s, e]) => t + e - s, 0);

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

/** `spans` (in order, not overlapping) cut into `n` parts of the same length: the first part, then the next. */
export function shares(spans: readonly Span[], n: number): Span[][] {
  const each = Math.floor(lengthMs(spans) / n);
  let rest: Span[] = [...spans];
  return Array.from({ length: n }, (_, i) => {
    // The last takes what rounding left over.
    const part = i === n - 1 ? rest : firstOf(rest, each);
    rest = subtract(rest, part);
    return part;
  });
}

/**
 * What agent-only time from `from` to `to` bills, in ms: time with an agent
 * running that isn't hands-on. `leftAt`: Papa's last input before the gap it's
 * in; null: he's present. The one place this rule is, so it can change alone.
 */
export function agentOnlyMs(from: number, to: number, leftAt: number | null): number {
  if (leftAt === null) return to - from;
  const a = Math.min(Math.max(from - leftAt, 0), TAIL_MS);
  const b = Math.min(Math.max(to - leftAt, 0), TAIL_MS);
  // The fade bills 1 - t / TAIL_MS at t after he left: its integral from a to b.
  return TAIL_SHAPE === 'flat' ? b - a : b - a - (b * b - a * a) / (2 * TAIL_MS);
}

/**
 * How fast an agent-only minute bills at `at`, per ms (deskTime's rule at an
 * instant): 0 while hands-on, 1 while present, fading after the last stretch
 * present ends; 0 if never present.
 */
export function deskRateAt(at: number, handsOn: readonly Span[], present: readonly Span[]): number {
  if (union(handsOn).some(([s, e]) => s <= at && at < e)) return 0;
  const here = joined([...present, ...handsOn], IDLE_MS).filter(([s]) => s <= at);
  const last = here.at(-1);
  if (!last) return 0;
  if (at < last[1]) return 1;
  const t = at - last[1];
  if (t >= TAIL_MS) return 0;
  return TAIL_SHAPE === 'flat' ? 1 : 1 - t / TAIL_MS;
}

/** Spans joined across overlaps and gaps of at most `gapMs`. */
export function joined(spans: readonly Span[], gapMs: number): Span[] {
  const sorted = spans.filter(([s, e]) => e >= s).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s - last[1] <= gapMs) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** An agent working on an issue. `open`: its time isn't logged yet, so what it bills goes to the issue. */
export interface AgentRun {
  issueId: string;
  span: Span;
  open: boolean;
}

/** Desk time per issue, per local day (YYYY-MM-DD), in ms. */
export type DeskTime = Map<string, Map<string, number>>;

/**
 * Desk time: each minute an agent ran that wasn't hands-on, billed by
 * agentOnlyMs and split evenly across the issues with an agent running then
 * (logged or not, so a minute's split never changes once one is logged). Only
 * the open runs' share is returned. `handsOn`: Papa's minutes already on an
 * issue or line. `present`: every other minute he was at the desk (on no
 * issue, or gaps he said he was there for); all of these up to IDLE_MS apart
 * join, and the tail fades from where the last such stretch ends.
 */
export function deskTime(
  runs: readonly AgentRun[],
  handsOn: readonly Span[],
  present: readonly Span[],
): DeskTime {
  const out: DeskTime = new Map();
  const live = runs.filter((r) => r.span[1] > r.span[0]);
  if (!live.some((r) => r.open)) return out;
  const here = joined([...present, ...handsOn], IDLE_MS);
  const hands = union(handsOn);
  const from = Math.min(...live.map((r) => r.span[0]));
  const to = Math.max(...live.map((r) => r.span[1]));
  const points = new Set<number>();
  for (const r of live) points.add(r.span[0]).add(r.span[1]);
  for (const [s, e] of [...here, ...hands])
    if (e > from && s < to) points.add(Math.max(s, from)).add(Math.min(e, to));
  for (let m = midnight(from, 1); m < to; m = midnight(m, 1)) points.add(m);
  const at = [...points].sort((a, b) => a - b);
  // Events: a run starts (+1) or ends (-1) at a point.
  const starts = [...live].sort((a, b) => a.span[0] - b.span[0]);
  const ends = [...live].sort((a, b) => a.span[1] - b.span[1]);
  const running = new Map<string, { all: number; open: number }>();
  const step = (r: AgentRun, d: 1 | -1) => {
    const c = running.get(r.issueId) ?? { all: 0, open: 0 };
    c.all += d;
    if (r.open) c.open += d;
    if (c.all) running.set(r.issueId, c);
    else running.delete(r.issueId);
  };
  let si = 0;
  let ei = 0;
  let hi = 0;
  let pi = 0;
  for (let i = 0; i < at.length - 1; i++) {
    const [a, b] = [at[i]!, at[i + 1]!];
    while (ei < ends.length && ends[ei]!.span[1] <= a) step(ends[ei++]!, -1);
    while (si < starts.length && starts[si]!.span[0] <= a) step(starts[si++]!, 1);
    if (!running.size) continue;
    while (hi < hands.length && hands[hi]![1] <= a) hi++;
    if (hands[hi] && hands[hi]![0] <= a) continue;
    while (pi < here.length && here[pi]![1] <= a) pi++;
    const present = here[pi] && here[pi]![0] <= a;
    // The last stretch he was present in ended at or before a; none: nothing ever bills.
    const leftAt = present ? null : (here[pi - 1]?.[1] ?? -Infinity);
    const each = agentOnlyMs(a, b, leftAt) / running.size;
    if (each <= 0) continue;
    const date = dayOf(a);
    for (const [issueId, c] of running) {
      if (!c.open) continue;
      const days = out.get(issueId) ?? new Map<string, number>();
      days.set(date, (days.get(date) ?? 0) + each);
      out.set(issueId, days);
    }
  }
  return out;
}

/**
 * An issue's time per local day, in ms: its hands-on spans, its desk time, and
 * hand adjustments (`adjustMs`, net) on the last day worked (on today if none
 * yet); taking off more than that day had takes the rest from the days before.
 */
export function dayMs(
  handsOn: readonly Span[],
  desk: ReadonlyMap<string, number> | undefined,
  adjustMs: number,
  now: number,
): Map<string, number> {
  const ms = new Map<string, number>();
  const add = (date: string, v: number) => ms.set(date, (ms.get(date) ?? 0) + v);
  for (const [s, e] of union(handsOn)) {
    for (let from = s; from < e;) {
      const to = Math.min(e, midnight(from, 1));
      add(dayOf(from), to - from);
      from = to;
    }
  }
  for (const [date, v] of desk ?? []) add(date, v);
  const days = [...ms.keys()].sort();
  if (adjustMs > 0) add(days.at(-1) ?? dayOf(now), adjustMs);
  else {
    let left = -adjustMs;
    for (const date of [...days].reverse()) {
      // Desk rework can take a logged day's time off (reworkDesk): nothing more comes off that day.
      const take = Math.min(left, Math.max(0, ms.get(date) ?? 0));
      add(date, -take);
      left -= take;
    }
  }
  return ms;
}

/** All of `dayMs`, in ms. */
export const sumMs = (days: ReadonlyMap<string, number>): number =>
  [...days.values()].reduce((t, v) => t + v, 0);

/**
 * The Harvest lines for an issue's time: one per calendar month, so each
 * month's invoice has its own. The month it's done in is dated the day it's
 * done; an earlier month, its last day worked. A line below 0 takes time off
 * the month's Harvest entry (reworkDesk). Lines that round to nothing are left out.
 */
export function monthLines(days: ReadonlyMap<string, number>, doneAt: number): DayTime[] {
  const doneOn = dayOf(doneAt);
  const months = new Map<string, { last: string; ms: number }>();
  for (const [date, v] of days) {
    const month = date.slice(0, 7);
    const m = months.get(month) ?? { last: date, ms: 0 };
    m.ms += v;
    if (date > m.last) m.last = date;
    months.set(month, m);
  }
  return [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, m]) => ({ date: month === doneOn.slice(0, 7) ? doneOn : m.last, hours: hours(m.ms) }))
    .filter((d) => d.hours !== 0);
}
