// How activity becomes time worked (the person's rules). Activity is spans: an
// agent working on the issue, or the person on it. Time between two bits of it
// counts only when the next one came within IDLE_MS; a longer gap counts
// nothing, so time stops at the last activity. Overlapping work on one issue
// counts once.
//
// The person's own time is the exception: it counts as exactly its spans, and
// joins nothing across a gap, before or after. In the app or on the UAT timer
// (ME-186), the gap is time they spent on something else, which counts there.
// Time away they counted (ME-152) is what they said: otherwise "5m" counted
// after leaving would join the issue's next activity up to ten minutes later
// and count more.

import type { DayTime } from '../../shared/models';
import { midnight } from '../../shared/days';

export const IDLE_MS = 10 * 60_000;

/** Activity this close after the last bit is stored as one span: fewer rows, the same time. */
export const JOIN_MS = 60_000;

export type Span = readonly [start: number, end: number];

/**
 * The stretches of work: spans joined across overlaps and gaps of at most
 * IDLE_MS, together with `exact` spans (the person's own time), which join nothing.
 */
export function stretches(spans: readonly Span[], exact: readonly Span[] = []): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s - last[1] <= IDLE_MS) last[1] = Math.max(last[1], e);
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

/** Harvest stores hundredths of an hour. */
const hours = (ms: number) => Math.round((ms / 3_600_000) * 100) / 100;

/**
 * Time per local day, for one Harvest entry each. Manual adjustments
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
