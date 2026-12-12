// Standby names (ME-135): kept topped up from a small model (faked here), kept
// across restarts, and never one an agent has had.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NamePool, type NamePoolDeps } from '../../src/core/agents/name-pool';
import { AGENT_NAMES, PLANT_NAMES } from '../../src/core/agents/names';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { fakeNameModel, madeUpName } from '../fakes/fake-names';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('NamePool', () => {
  let repos: Repos;
  let taken: Set<string>;
  const pools: NamePool[] = [];
  const pool = (deps: Partial<NamePoolDeps>) => {
    const p = new NamePool({ repo: repos.namePool, style: PLANT_NAMES, taken: () => taken, ...deps });
    pools.push(p);
    return p;
  };

  beforeEach(() => {
    repos = createRepos(openDatabase(':memory:'));
    taken = new Set();
  });

  afterEach(() => {
    for (const p of pools.splice(0)) p.close();
    vi.useRealTimers();
    repos.db.close();
  });

  it('fills up to its size, in asks of at most 50, and keeps them across a restart', async () => {
    const model = fakeNameModel();
    await pool({ ask: model.ask, size: 120 }).refill();
    expect(model.asks.map((a) => /Make up (\d+)/.exec(a.prompt)?.[1])).toEqual(['50', '50', '20']);
    expect(model.asks[0]?.prompt).toContain(AGENT_NAMES.slice(0, 12).join(', '));
    const names = pool({}).list();
    expect(names).toHaveLength(120);
    expect(names.slice(0, 2)).toEqual([madeUpName(0), madeUpName(1)]);
    // As after a restart: a new pool over the same database has them, and asks for none.
    const again = fakeNameModel();
    const restarted = pool({ ask: again.ask, size: 120 });
    restarted.refillSoon();
    expect(restarted.list()).toEqual(names);
    expect(again.asks).toEqual([]);
  });

  it('keeps only fresh single words: not taken, not the app’s own, not on standby, not twice', async () => {
    taken = new Set(['pip-was-here', 'madeb']);
    const model = fakeNameModel((_count, call) =>
      call === 0
        ? ['1. Madea', '- madea', 'Madeb', 'moss', 'Two words', 'x', 'Thistle!', '• Madec', 'Majordomo plus']
        : ['Madec', 'Mader', 'Mades'],
    );
    const p = pool({ ask: model.ask, size: 4 });
    await p.refill();
    expect(p.list()).toEqual(['Madea', 'Madec', 'Mader', 'Mades']);
    // Says which to avoid.
    expect(model.asks[1]?.prompt).toMatch(/none of these \(already used\): .*madea.*moss.*madeb/);
  });

  it('drops a name given away while the model was answering', async () => {
    const model = fakeNameModel((count, call) => {
      if (call === 0) taken.add('madea');
      return call === 0 ? ['Madea', 'Madeb'] : ['Madec'];
    });
    const p = pool({ ask: model.ask, size: 2 });
    await p.refill();
    expect(p.list()).toEqual(['Madeb', 'Madec']);
  });

  it('gives the oldest name still free when taken, drops those taken since, and tops up', async () => {
    const model = fakeNameModel();
    const p = pool({ ask: model.ask, size: 3 });
    await p.refill();
    taken.add('madea');
    expect(p.take((n) => !taken.has(n.toLowerCase()))).toBe('Madeb');
    // Madea went too: taken by hand, so of no use.
    expect(p.list()).toEqual(['Madec']);
    await until(() => p.list().length === 3);
    expect(p.list()[0]).toBe('Madec');
    // None free: none given, and all dropped.
    expect(p.take(() => false)).toBeUndefined();
    expect(p.list()).toEqual([]);
  });

  it('asks once for callers alongside', async () => {
    const model = fakeNameModel();
    const p = pool({ ask: model.ask, size: 5 });
    await Promise.all([p.refill(), p.refill(), p.refill()]);
    expect(model.asks).toHaveLength(1);
    expect(p.list()).toHaveLength(5);
  });

  it('gives up after three replies with nothing new, and tries again later, waiting longer each time', async () => {
    vi.useFakeTimers();
    let answer = false;
    const model = fakeNameModel((count) => (answer ? ['Madea', 'Madeb'].slice(0, count) : ['Pip', 'Moss']));
    const log = vi.fn();
    const p = pool({ ask: model.ask, size: 2, retryMs: { first: 1_000, max: 3_000 }, log });
    await expect(p.refill()).rejects.toThrow('the model gave no new names 3 times in a row');
    expect(model.asks).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(999);
    expect(model.asks).toHaveLength(3);
    // Tried again by itself, failing again (told in the log), then waits twice as long.
    await vi.advanceTimersByTimeAsync(1);
    expect(model.asks).toHaveLength(6);
    expect(log).toHaveBeenCalledWith(
      "Couldn't make up standby names: the model gave no new names 3 times in a row",
    );
    answer = true;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(model.asks).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.list()).toEqual(['Madea', 'Madeb']);
  });

  it('retries a failed ask (offline, say) later, and stops when closed', async () => {
    vi.useFakeTimers();
    let online = false;
    const model = fakeNameModel((count) => {
      if (!online) throw new Error('fetch failed');
      return ['Madea', 'Madeb'].slice(0, count);
    });
    const p = pool({ ask: model.ask, size: 2, retryMs: { first: 1_000, max: 1_000 }, log: () => undefined });
    await expect(p.refill()).rejects.toThrow('fetch failed');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(model.asks).toHaveLength(2);
    online = true;
    p.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(model.asks).toHaveLength(2);
    expect(p.list()).toEqual([]);
  });

  it('keeps to its wait after a failure when a name is taken, unless told to try now', async () => {
    vi.useFakeTimers();
    const model = fakeNameModel();
    const p = pool({
      ask: model.ask,
      size: 2,
      retryMs: { first: 60_000, max: 60_000 },
      log: () => undefined,
    });
    repos.namePool.add('plants', ['Madex', 'Madey']);
    model.fail = new Error('fetch failed');
    p.take(() => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(model.asks).toHaveLength(1);
    // Offline: taking another doesn't ask again before the wait is up.
    p.take(() => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(model.asks).toHaveLength(1);
    model.fail = undefined;
    p.refillSoon({ now: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.list()).toHaveLength(2);
  });

  it('lets a caller waiting for any name go after the first batch, even if a later one fails', async () => {
    const model = fakeNameModel((count, call) => {
      if (call > 0) throw new Error('fetch failed');
      return ['Madea', 'Madeb'].slice(0, count);
    });
    const p = pool({ ask: model.ask, size: 4, log: () => undefined });
    await p.whenAny();
    expect(p.list()).toEqual(['Madea', 'Madeb']);
    // A failure before any name came is passed on.
    const empty = pool({
      ask: fakeNameModel(() => {
        throw new Error('offline');
      }).ask,
      size: 2,
    });
    repos.namePool.remove('plants', p.list());
    await expect(empty.whenAny()).rejects.toThrow('offline');
  });

  it('stops a model call under way when closed, and keeps nothing it says after', async () => {
    let signal: AbortSignal | undefined;
    let answer: (reply: string) => void = () => undefined;
    const p = pool({
      ask: (_prompt, _system, s) => {
        signal = s;
        return new Promise((resolve) => (answer = resolve));
      },
      size: 2,
    });
    const filling = p.refill();
    await until(() => signal !== undefined);
    p.close();
    expect(signal?.aborted).toBe(true);
    answer('Madea\nMadeb');
    await filling;
    expect(p.list()).toEqual([]);
  });

  it('without a model, makes none: refilling says so, and topping up does nothing', async () => {
    const p = pool({ size: 2 });
    p.refillSoon();
    await expect(p.refill()).rejects.toThrow('nothing is set up to make them up');
    expect(p.list()).toEqual([]);
  });
});
