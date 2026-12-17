import { describe, expect, it } from 'vitest';
import {
  agentOnlyMs,
  dayMs,
  deskRateAt,
  deskTime,
  IDLE_MS,
  joined,
  monthLines,
  TAIL_MS,
  type AgentRun,
  type Span,
} from '../../src/core/time/spans';

const MIN = 60_000;
/** Local time on Dec 3, 2026 (hours past midnight may run into Dec 4). */
const at = (h: number, m = 0) => new Date(2026, 11, 3, h, m).getTime();
const run = (issueId: string, from: number, to: number, open = true): AgentRun => ({
  issueId,
  span: [from, to],
  open,
});
/** deskTime as minutes per issue per day, for reading. */
const desk = (runs: AgentRun[], handsOn: Span[], present: Span[]) =>
  Object.fromEntries(
    [...deskTime(runs, handsOn, present)].map(([id, days]) => [
      id,
      Object.fromEntries([...days].map(([d, ms]) => [d, ms / MIN])),
    ]),
  );

describe('agent-only time (model D)', () => {
  it('bills in full while the person is present, then fades to nothing over the tail', () => {
    expect(agentOnlyMs(0, 20 * MIN, null)).toBe(20 * MIN);
    // A 30-minute linear fade from 1 to 0: half of it.
    expect(TAIL_MS).toBe(30 * MIN);
    expect(agentOnlyMs(0, 60 * MIN, 0)).toBe(15 * MIN);
    // The first 10 minutes fade least: 10 - 10² / 60.
    expect(agentOnlyMs(0, 10 * MIN, 0)).toBe(500_000); // 8 1/3 minutes;
    expect(agentOnlyMs(TAIL_MS, 2 * TAIL_MS, 0)).toBe(0);
  });

  it('joins presence up to half an hour apart, and no more', () => {
    expect(IDLE_MS).toBe(30 * MIN);
    expect(
      joined(
        [
          [0, 0],
          [IDLE_MS, IDLE_MS],
          [2 * IDLE_MS + 1, 2 * IDLE_MS + 1],
        ],
        IDLE_MS,
      ),
    ).toEqual([
      [0, IDLE_MS],
      [2 * IDLE_MS + 1, 2 * IDLE_MS + 1],
    ]);
  });

  it('a worked morning: several agents, split evenly, then one tail after the person leaves', () => {
    // Present 9–10. Pip on GRN-42 9–12; Moss on GRN-43 9:30–10:30.
    // 9–9:30: 30 to GRN-42. 9:30–10: 15 each. 10–10:30: the 15-minute tail, 7.5 each. Then nothing.
    expect(
      desk([run('GRN-42', at(9), at(12)), run('GRN-43', at(9, 30), at(10, 30))], [], [[at(9), at(10)]]),
    ).toEqual({ 'GRN-42': { '2026-12-03': 52.5 }, 'GRN-43': { '2026-12-03': 22.5 } });
  });

  it('inputs up to half an hour apart keep the person present; one after a longer gap starts a new tail', () => {
    // Seen at 9, 9:20 and 9:45 (present 9–9:45), then at 10:30. Pip runs 9–11.
    // 45 present + 15 tail from 9:45 + nothing to 10:30 + 15 tail from 10:30.
    const seen: Span[] = [9 * 60, 9 * 60 + 20, 9 * 60 + 45, 10 * 60 + 30].map((m) => [at(0, m), at(0, m)]);
    expect(desk([run('GRN-42', at(9), at(11))], [], seen)).toEqual({ 'GRN-42': { '2026-12-03': 75 } });
  });

  it('claiming time away at the desk bills the agents across the gap', () => {
    const runs = [run('GRN-42', at(9), at(12))];
    const morning: Span[] = [
      [at(9), at(9, 30)],
      [at(11, 30), at(12)],
    ];
    // 30 + the 15-minute tail + 30.
    expect(desk(runs, [], morning)).toEqual({ 'GRN-42': { '2026-12-03': 75 } });
    // "At my desk" for the 2 hours between: all of it.
    expect(desk(runs, [], [...morning, [at(9, 30), at(11, 30)]])).toEqual({
      'GRN-42': { '2026-12-03': 180 },
    });
  });

  it("bills nothing while the person's hands are on something: that minute is already theirs", () => {
    // Hands on 9–9:20, then gone: the tail fades from 9:20.
    expect(desk([run('GRN-42', at(9), at(10))], [[at(9), at(9, 20)]], [])).toEqual({
      'GRN-42': { '2026-12-03': 15 },
    });
  });

  it('overnight, an agent left running bills at most one tail', () => {
    // Present 16:00–17:30; Pip runs 17:00 to 9:00 the next day; the person is back at 8:30.
    expect(
      desk(
        [run('GRN-42', at(17), at(24 + 9))],
        [],
        [
          [at(16), at(17, 30)],
          [at(24 + 8, 30), at(24 + 9)],
        ],
      ),
    ).toEqual({ 'GRN-42': { '2026-12-03': 45, '2026-12-04': 30 } });
  });

  it('bills nothing with no agent running, or with the person never there', () => {
    expect(desk([], [], [[at(9), at(10)]])).toEqual({});
    expect(desk([run('GRN-42', at(9), at(9))], [], [[at(9), at(10)]])).toEqual({});
    expect(desk([run('GRN-42', at(9), at(10))], [], [])).toEqual({});
  });

  it('splits a minute 1/k across the issues agents run on, a logged one keeping its share', () => {
    const present: Span[] = [[at(9), at(10)]];
    expect(
      desk(
        [run('GRN-42', at(9), at(10)), run('GRN-43', at(9), at(10)), run('GRN-44', at(9), at(10), false)],
        [],
        present,
      ),
    ).toEqual({ 'GRN-42': { '2026-12-03': 20 }, 'GRN-43': { '2026-12-03': 20 } });
    // Only logged runs: nothing open to bill to.
    expect(desk([run('GRN-44', at(9), at(10), false)], [], present)).toEqual({});
  });

  it('dates each minute by the day it was in', () => {
    expect(desk([run('GRN-42', at(23, 30), at(24, 30))], [], [[at(23), at(25)]])).toEqual({
      'GRN-42': { '2026-12-03': 30, '2026-12-04': 30 },
    });
  });
});

describe('how fast desk time bills at an instant', () => {
  it("bills nothing while the person's hands are on something, nor before they were ever there", () => {
    expect(deskRateAt(at(9, 10), [[at(9), at(9, 20)]], [[at(9), at(10)]])).toBe(0);
    expect(deskRateAt(at(9), [], [[at(10), at(11)]])).toBe(0);
    expect(deskRateAt(at(9), [], [])).toBe(0);
  });

  it('bills in full while they are there, then fades over the tail to nothing', () => {
    const present: Span[] = [[at(9), at(10)]];
    expect(deskRateAt(at(9, 30), [], present)).toBe(1);
    expect(deskRateAt(at(10), [], present)).toBe(1);
    expect(deskRateAt(at(10, 15), [], present)).toBeCloseTo(0.5);
    expect(deskRateAt(at(10, 24), [], present)).toBeCloseTo(1 - 24 / 30);
    expect(deskRateAt(at(10) + TAIL_MS, [], present)).toBe(0);
    expect(deskRateAt(at(11), [], present)).toBe(0);
    // A moment's input is a stretch of its own; hands on something is presence too, so the tail fades from its end.
    expect(deskRateAt(at(9, 15), [], [[at(9), at(9)]])).toBeCloseTo(0.5);
    expect(deskRateAt(at(9, 26), [[at(9), at(9, 20)]], [])).toBeCloseTo(0.8);
  });

  it('joins stretches up to half an hour apart, and fades from the last one before the instant', () => {
    // 20 minutes apart: one stretch, so still there in the gap.
    expect(
      deskRateAt(
        at(9, 20),
        [],
        [
          [at(9), at(9, 10)],
          [at(9, 30), at(9, 40)],
        ],
      ),
    ).toBe(1);
    // Hands-on joins presence the same way.
    expect(deskRateAt(at(9, 20), [[at(9, 30), at(9, 40)]], [[at(9), at(9, 10)]])).toBe(1);
    // 40 minutes apart (over IDLE_MS): in the gap, the tail from 9:10 fades.
    expect(IDLE_MS).toBe(30 * MIN);
    expect(
      deskRateAt(
        at(9, 25),
        [],
        [
          [at(9), at(9, 10)],
          [at(9, 50), at(10)],
        ],
      ),
    ).toBeCloseTo(0.5);
    // A stretch starting after the instant doesn't count yet.
    expect(
      deskRateAt(
        at(9, 25),
        [],
        [
          [at(9), at(9, 10)],
          [at(11), at(12)],
        ],
      ),
    ).toBeCloseTo(0.5);
  });
});

describe("an issue's time per day and its Harvest lines", () => {
  const minutesOf = (days: Map<string, number>) =>
    Object.fromEntries([...days].map(([d, ms]) => [d, ms / MIN]));

  it('adds hands-on spans (split at midnight), desk time, and hand adjustments on the last day worked', () => {
    const handsOn: Span[] = [[at(23, 50), at(24, 20)]];
    const deskDays = new Map([['2026-12-03', 5 * MIN]]);
    expect(minutesOf(dayMs(handsOn, deskDays, 0, at(25)))).toEqual({ '2026-12-03': 15, '2026-12-04': 20 });
    expect(minutesOf(dayMs(handsOn, deskDays, 5 * MIN, at(25)))).toEqual({
      '2026-12-03': 15,
      '2026-12-04': 25,
    });
    // Taking off more than the last day had takes the rest from the day before.
    expect(minutesOf(dayMs(handsOn, deskDays, -25 * MIN, at(25)))).toEqual({
      '2026-12-03': 10,
      '2026-12-04': 0,
    });
    // Nothing worked yet: an adjustment goes on today.
    expect(minutesOf(dayMs([], undefined, 6 * MIN, at(12)))).toEqual({ '2026-12-03': 6 });
  });

  it('one line per month: an earlier month on its last day worked, the done month on the done day', () => {
    const days = new Map([
      ['2026-11-29', 60 * MIN],
      ['2026-11-30', 30 * MIN],
      ['2026-12-01', 15 * MIN],
    ]);
    expect(monthLines(days, at(14))).toEqual([
      { date: '2026-11-30', hours: 1.5 },
      { date: '2026-12-03', hours: 0.25 },
    ]);
    // Done in a month it wasn't worked in: each month on its last day worked.
    expect(monthLines(new Map([['2026-11-30', 30 * MIN]]), at(14))).toEqual([
      { date: '2026-11-30', hours: 0.5 },
    ]);
    // A month that rounds to nothing has no line.
    expect(monthLines(new Map([['2026-10-31', 10_000]]), at(14))).toEqual([]);
  });
});
