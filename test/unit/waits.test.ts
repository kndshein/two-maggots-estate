import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVING_EVERY_MS, Waits, isWatcher } from '../../src/core/agents/waits';

const MIN = 60_000;
const dev = { id: 'dev', description: 'Dev server', command: 'npm run dev' };
const build = { id: 'build', description: 'Build', command: 'npm run build' };
const review = { id: 'review', description: 'Review the change' };

describe('what an agent waits on', () => {
  let checks: number[];
  let waits: Waits;
  let start: number;
  /** A check that finds the dev server, listening since then. */
  const found = (since: number, id = 'dev') =>
    waits.found('a', new Map([[id, since]]), Date.now(), Date.now());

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
    expect(found(0)).toEqual([]);
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toHaveLength(1);
    waits.update('b', [build], false);
    waits.forget('b');
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toHaveLength(1);
  });

  it('takes a watcher (no port to find) as a server from the start: it never gets anywhere', () => {
    const watcher = { id: 'w', description: 'Types', command: 'npx tsc --noEmit -w' };
    waits.update('a', [watcher], false);
    vi.advanceTimersByTime(60 * MIN);
    expect(checks).toEqual([]);
    expect(waits.isServer('a', 'w')).toBe(true);
    expect(waits.backgroundWorks('a')).toBe(false);
    waits.update('a', [watcher], true);
    expect(waits.heldBy('a')).toBe('servers');
    for (const c of [
      'vitest --watch',
      'npm run watch',
      'tail -f out.log',
      'watchexec -e ts make',
      'jest --watchAll',
    ])
      expect(isWatcher(c), c).toBe(true);
    for (const c of ['npx vitest run', 'npm run build', 'grep -w watch src', 'git log -5', 'npm run dev'])
      expect(isWatcher(c), c).toBe(false);
  });

  it('takes a watch flag turned off as no watcher, and one turned on as one', () => {
    for (const c of [
      'jest --watchAll=false',
      'vitest --watch=false',
      'vitest --watch=0 run',
      'vitest --watch false',
      'vitest --watch=FALSE',
      'jest --watchAll FALSE',
      'vitest --watch 0 run',
      'vitest --watch=no',
      'vitest --watch=off',
      'vitest --no-watch',
      'vitest --watch --watch=false', // The last one given wins.
      'vitest --watch="false"', // Quoted values are read as written.
      "jest --watchAll 'FALSE'",
      'git commit -m "Run vitest --watch" && vitest run', // A flag inside quotes isn't one.
      'gh pr checks 12 --watch', // It waits for checks, then ends.
      'jest --watchman', // Another flag: how jest finds files.
    ])
      expect(isWatcher(c), c).toBe(false);
    for (const c of [
      'jest --watchAll',
      'vitest --watch',
      'vitest --watch=true',
      'jest --watchAll=true',
      'vitest --watch=TRUE',
      'vitest --watch 1',
      'vitest --watch src', // A word after it that isn't true or false is another argument.
      'node --watch-path=src server.js',
      'vitest --watch=false --watch',
    ])
      expect(isWatcher(c), c).toBe(true);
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
    expect(found(start + 2 * MIN)).toEqual([[start + 8 * MIN, start + 12 * MIN]]);
    // Once only.
    expect(found(start + 2 * MIN)).toBeNull();
  });

  it('a server that stopped doesn’t come back as one when a new command takes its id', () => {
    waits.update('a', [dev], false);
    found(0);
    waits.update('a', [], false);
    expect(waits.isServer('a', 'dev')).toBe(false);
    waits.update('a', [dev], false);
    expect(waits.isServer('a', 'dev')).toBe(false);
  });

  describe('a background subagent that waits on a command', () => {
    const on = (...waitsOn: Array<typeof dev>) => ({ ...review, waitsOn });

    it('counts as that command while it does, and as itself before and after', () => {
      waits.update('a', [review], false);
      vi.advanceTimersByTime(5 * MIN);
      waits.update('a', [on(dev)], false);
      expect(waits.background('a')).toEqual([on(dev)]);
      expect(waits.backgroundWorks('a')).toBe(true); // Not known to be a server yet.
      vi.advanceTimersByTime(14_000);
      expect(checks).toEqual([]); // As most commands end within seconds.
      vi.advanceTimersByTime(10 * MIN - 14_000);
      expect(checks[0]).toBe(5 * MIN + 15_000);
      expect(found(start + 7 * MIN)).toEqual([[start + 7 * MIN, start + 15 * MIN]]);
      expect(waits.backgroundWorks('a')).toBe(false);
      expect(waits.isServer('a', 'review')).toBe(false); // It goes on once its command is cut off.
      waits.update('a', [review], false);
      expect(waits.backgroundWorks('a')).toBe(true);
    });

    it('keeps the time of other work, and of itself, off what its server takes away', () => {
      waits.update('a', [on(dev)], false);
      vi.advanceTimersByTime(4 * MIN);
      waits.update('a', [on(dev), build], false);
      vi.advanceTimersByTime(4 * MIN);
      waits.update('a', [on(dev)], false);
      vi.advanceTimersByTime(4 * MIN);
      expect(found(start + MIN)).toEqual([
        [start + MIN, start + 4 * MIN],
        [start + 8 * MIN, start + 12 * MIN],
      ]);
    });

    it('is free of a server moved to the background, which stays one', () => {
      waits.update('a', [on(dev)], false);
      vi.advanceTimersByTime(2 * MIN);
      found(start);
      waits.update('a', [review, { ...dev, id: 'task-1', heldAs: 'dev' }], false);
      expect(waits.isServer('a', 'task-1')).toBe(true);
      expect(waits.backgroundWorks('a')).toBe(true);
    });
  });

  it('keeps when it waited on work whose id came back, until no command beside it can be a server', () => {
    waits.update('a', [dev, review], false);
    vi.advanceTimersByTime(3 * MIN);
    waits.update('a', [dev], false);
    vi.advanceTimersByTime(3 * MIN);
    waits.update('a', [dev, review], false);
    vi.advanceTimersByTime(3 * MIN);
    expect(found(start)).toEqual([[start + 3 * MIN, start + 6 * MIN]]);
  });
});
