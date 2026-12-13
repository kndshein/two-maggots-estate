import { describe, expect, it } from 'vitest';
import { byDay, firstOf, IDLE_MS, totalMs } from '../../src/core/time/spans';

const MIN = 60_000;
const H = 60 * MIN;
// Local noon, so a few hours either way stays on one day.
const NOON = new Date(2026, 11, 3, 12).getTime();

describe('time from activity', () => {
  it('counts a gap only when activity came back within ten minutes', () => {
    // Active at 0, again at 8 min (counts 8), then nothing for 25 min (doesn't count), then 5 more.
    expect(
      totalMs([
        [0, 0],
        [8 * MIN, 8 * MIN],
        [33 * MIN, 38 * MIN],
      ]),
    ).toBe(13 * MIN);
    expect(
      totalMs([
        [0, 0],
        [IDLE_MS, IDLE_MS],
      ]),
    ).toBe(IDLE_MS);
    expect(
      totalMs([
        [0, 0],
        [IDLE_MS + 1, IDLE_MS + 1],
      ]),
    ).toBe(0);
  });

  it('counts overlapping work once, and joins the person and agents on one issue', () => {
    expect(
      totalMs([
        [0, H],
        [30 * MIN, 90 * MIN],
        [95 * MIN, 95 * MIN],
      ]),
    ).toBe(95 * MIN);
  });

  it('a lone moment of activity is no time at all', () => {
    expect(totalMs([[5, 5]])).toBe(0);
  });
});

describe('the first part of spans', () => {
  it('takes from the earliest span on, splitting the last one it needs', () => {
    expect(
      firstOf(
        [
          [0, 10],
          [20, 30],
        ],
        15,
      ),
    ).toEqual([
      [0, 10],
      [20, 25],
    ]);
    expect(
      firstOf(
        [
          [0, 10],
          [20, 30],
        ],
        10,
      ),
    ).toEqual([[0, 10]]);
    expect(firstOf([[0, 10]], 50)).toEqual([[0, 10]]);
  });
});

describe('time per day', () => {
  it('splits work across midnight into one entry per day', () => {
    const late = new Date(2026, 11, 3, 23).getTime();
    expect(byDay([[late, late + 2 * H]], 0, late)).toEqual([
      { date: '2026-12-03', hours: 1 },
      { date: '2026-12-04', hours: 1 },
    ]);
  });

  it('puts time added by hand on the last day worked, or today if there is none', () => {
    const before = new Date(2026, 11, 1, 12).getTime();
    expect(
      byDay(
        [
          [before, before + H],
          [NOON, NOON + H],
        ],
        15 * MIN,
        NOON,
      ),
    ).toEqual([
      { date: '2026-12-01', hours: 1 },
      { date: '2026-12-03', hours: 1.25 },
    ]);
    expect(byDay([], 30 * MIN, NOON)).toEqual([{ date: '2026-12-03', hours: 0.5 }]);
  });

  it('takes time off the last day first, then the days before, never below nothing', () => {
    const before = new Date(2026, 11, 1, 12).getTime();
    expect(
      byDay(
        [
          [before, before + H],
          [NOON, NOON + 30 * MIN],
        ],
        -45 * MIN,
        NOON,
      ),
    ).toEqual([{ date: '2026-12-01', hours: 0.75 }]);
    expect(byDay([[NOON, NOON + 30 * MIN]], -2 * H, NOON)).toEqual([]);
  });
});
