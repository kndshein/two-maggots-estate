import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVING_EVERY_MS, Waits } from '../../src/core/agents/waits';

const MIN = 60_000;
const dev = { id: 'dev', description: 'Dev server', command: 'npm run dev' };
const build = { id: 'build', description: 'Build', command: 'npm run build' };
const review = { id: 'review', description: 'Review the change' };

describe('what an agent waits on', () => {
  let checks: number[];
  let waits: Waits;
  let start: number;

  beforeEach(() => {
    vi.useFakeTimers();
    start = Date.now();
    checks = [];
    waits = new Waits({ check: () => checks.push(Date.now() - start), now: Date.now });
  });
  afterEach(() => void vi.useRealTimers());

  it('is checked for servers as it starts, then every five minutes for as long as it runs', () => {
    waits.update('a', [dev], false);
    vi.advanceTimersByTime(21 * MIN);
    expect(checks).toEqual([0, 15_000, MIN, 5 * MIN, 10 * MIN, 15 * MIN, 20 * MIN]);
    expect(SERVING_EVERY_MS).toBe(5 * MIN);
    waits.update('a', [], false);
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toHaveLength(7);
  });

  it('isn’t checked once it’s found to be a server, if it’s no command, or once the session ended', () => {
    waits.update('a', [review], false);
    vi.advanceTimersByTime(10 * MIN);
    expect(checks).toEqual([]);
    waits.update('a', [review, dev], false);
    vi.advanceTimersByTime(0);
    expect(waits.found('a', new Map([['dev', 0]]), Date.now())).toEqual([]);
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toHaveLength(1);
    waits.update('b', [build], false);
    waits.forget('b');
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toHaveLength(1);
  });

  it('isn’t checked as it starts when it holds a turn, as most commands end within seconds', () => {
    waits.update('a', [dev], true);
    vi.advanceTimersByTime(14_000);
    waits.update('a', [build], true);
    vi.advanceTimersByTime(MIN);
    expect(checks).toEqual([29_000, 74_000]);
  });

  it('takes off only the time nothing else was waited on, what ended meanwhile included', () => {
    waits.update('a', [dev, build], false);
    vi.advanceTimersByTime(8 * MIN);
    waits.update('a', [dev], false); // The build ends.
    vi.advanceTimersByTime(4 * MIN);
    const found = waits.found('a', new Map([['dev', start + 2 * MIN]]), Date.now());
    expect(found).toEqual([[start + 8 * MIN, start + 12 * MIN]]);
    // Once only.
    expect(waits.found('a', new Map([['dev', start + 2 * MIN]]), Date.now())).toBeNull();
  });

  it('a server that stopped doesn’t come back as one when a new command takes its id', () => {
    waits.update('a', [dev], false);
    waits.found('a', new Map([['dev', 0]]), Date.now());
    waits.update('a', [], false);
    expect(waits.isServer('a', 'dev')).toBe(false);
    waits.update('a', [dev], false);
    expect(waits.isServer('a', 'dev')).toBe(false);
  });
});
