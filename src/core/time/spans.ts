// How activity becomes time worked (the person's rules). Activity is spans:
// an agent working on the issue, or the person active on it in the app (a
// moment, start = end). Time between two bits of activity counts only when the
// next one came within IDLE_MS; a longer gap counts nothing, so time stops at
// the last activity. Overlapping work on one issue counts once.

import type { DayTime } from '../../shared/models';
import { midnight } from '../../shared/days';

export const IDLE_MS = 10 * 60_000;

/** Activity this close after the last bit is stored as one span: fewer rows, the same time. */
export const JOIN_MS = 60_000;

export type Span = readonly [start: number, end: number];

/** The stretches of work: spans joined across overlaps and gaps of at most IDLE_MS. */
export function stretches(spans: readonly Span[], idleMs = IDLE_MS): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s - last[1] <= idleMs) last[1] = Math.max(last[1], e);
    else out.push([s, Math.max(s, e)]);
  }
  return out;
}

export function totalMs(spans: readonly Span[], idleMs = IDLE_MS): number {
  return stretches(spans, idleMs).reduce((t, [s, e]) => t + e - s, 0);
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
export function byDay(spans: readonly Span[], adjustMs: number, now: number, idleMs = IDLE_MS): DayTime[] {
  const ms = new Map<string, number>();
  const add = (date: string, v: number) => ms.set(date, (ms.get(date) ?? 0) + v);
  for (const [s, e] of stretches(spans, idleMs)) {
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
