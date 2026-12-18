import { describe, expect, it } from 'vitest';
import { byDay, firstOf, hours, LEGACY_JOIN_MS, totalMs, type Span } from '../../src/core/time/spans';

const MIN = 60_000;
const H = 60 * MIN;
// Local noon, so a few hours either way stays on one day.
const NOON = new Date(2026, 11, 3, 12).getTime();

describe('time from activity', () => {
  it('(legacy, the server report) counts a gap only when activity came back within ten minutes', () => {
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
        [LEGACY_JOIN_MS, LEGACY_JOIN_MS],
      ]),
    ).toBe(LEGACY_JOIN_MS);
    expect(
      totalMs([
        [0, 0],
        [LEGACY_JOIN_MS + 1, LEGACY_JOIN_MS + 1],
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

  it('counts time away the person counted as just that, joined to nothing across a gap', () => {
    const away: Span[] = [[5 * MIN, 10 * MIN]];
    // Activity at 0 and 18: 18 minutes apart, so neither joins the 5 counted in between.
    expect(
      totalMs(
        [
          [0, 0],
          [18 * MIN, 18 * MIN],
        ],
        away,
      ),
    ).toBe(5 * MIN);
    // Activity at 0 and 8 joins on its own (0 to 8); the 5 counted overlap it, so they count once: 0 to 10.
    expect(
      totalMs(
        [
          [0, 0],
          [8 * MIN, 8 * MIN],
        ],
        away,
      ),
    ).toBe(10 * MIN);
    expect(byDay([], 0, 0, [[NOON, NOON + 30 * MIN]])).toEqual([{ date: '2026-12-03', hours: 0.5 }]);
  });

  it('a lone moment of activity is no time at all', () => {
    expect(totalMs([[5, 5]])).toBe(0);
  });
});

describe('hours', () => {
  it('rounds to hundredths, halves to the even one, so even splits bill no more than they had', () => {
    expect([hours(7.5 * MIN), hours(22.5 * MIN), hours(-7.5 * MIN), hours(-22.5 * MIN)]).toEqual([
      0.12, 0.38, -0.12, -0.38,
    ]);
    // Two lines of 7.5 minutes: no more than the 15 they split.
    expect(hours(7.5 * MIN) * 2).toBeLessThanOrEqual(hours(15 * MIN));
    expect([hours(20 * MIN), hours(40 * MIN), hours(7.6 * MIN), hours(0)]).toEqual([0.33, 0.67, 0.13, 0]);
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
