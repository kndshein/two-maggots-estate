import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECTS_FRESH_MS, PROJECTS_TICK_MS, keepProjectNames } from '../../src/core/linear/project-names';
import { clientCode, projectCode } from '../../src/shared/linear';

describe("a client's code (ME-205)", () => {
  it('is what comes before the first ":" of the project name', () => {
    expect(projectCode('MB: 2026-Q4')).toBe('MB');
    expect(projectCode(' WT :2026: Q4')).toBe('WT');
    expect(projectCode('2026-Q4')).toBeNull();
    expect(projectCode(': 2026-Q4')).toBeNull();
    expect(projectCode(null)).toBeNull();
  });

  it("is shown only when it isn't the issue's own team prefix", () => {
    expect(clientCode('MB: 2026-Q4', 'QQ-41')).toBe('MB');
    expect(clientCode('qq: 2026-Q4', 'QQ-12')).toBeNull();
    expect(clientCode(null, 'QQ-41')).toBeNull();
  });
});

describe('keepProjectNames', () => {
  afterEach(() => vi.useRealTimers());

  it('asks soon after start and every tick, while signed in, for at most 25 due', async () => {
    vi.useFakeTimers();
    const asked: string[][] = [];
    const befores: number[] = [];
    let signedIn = true;
    let fail = false;
    const stop = keepProjectNames({
      signedIn: () => signedIn,
      due: (before) => {
        befores.push(before);
        return Array.from({ length: 30 }, (_, i) => `ZZ-${i}`);
      },
      fetch: async (ids) => {
        asked.push([...ids]);
        if (fail) throw new Error('offline');
      },
      now: () => PROJECTS_FRESH_MS + 5,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(25);
    expect(befores).toEqual([5]);
    fail = true; // A failure waits for the next tick.
    await vi.advanceTimersByTimeAsync(PROJECTS_TICK_MS);
    expect(asked).toHaveLength(2);
    signedIn = false;
    await vi.advanceTimersByTimeAsync(PROJECTS_TICK_MS);
    expect(asked).toHaveLength(2);
    signedIn = true;
    stop();
    await vi.advanceTimersByTimeAsync(PROJECTS_TICK_MS);
    expect(asked).toHaveLength(2);
  });
});
