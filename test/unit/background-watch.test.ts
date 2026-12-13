import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentManager } from '../../src/core/agents/agent-manager';
import { BackgroundWatch, CHECK_EVERY_MS } from '../../src/core/agents/background-watch';
import type { LongRunningWork } from '../../src/shared/models';

const MIN = 60_000;

/** Just what the watch uses of AgentManager: agents, their background work, and its two signals. */
function fakeAgents() {
  const roles = new Map<string, 'worker' | 'lead'>([
    ['pip', 'worker'],
    ['major', 'lead'],
  ]);
  const tasks = new Map<string, string[]>();
  const listeners: Array<(id: string) => void> = [];
  const agents = {
    get: (id: string) => (roles.has(id) ? { id, role: roles.get(id) } : undefined),
    awaitedBackground: (id: string) => (tasks.get(id) ?? []).map((description) => ({ description })),
    isClosing: () => false,
    onBackgroundChange: (l: (id: string) => void) => listeners.push(l),
    // A turn's end leaves the work as it was: these tests change it through background events.
    onTurnEnd: () => undefined,
  };
  const set = (id: string, list: string[]) => {
    tasks.set(id, list);
    for (const l of listeners) l(id);
  };
  return { agents: agents as unknown as AgentManager, set };
}

describe('background work checked on while it runs', () => {
  let fake: ReturnType<typeof fakeAgents>;
  let watch: BackgroundWatch;
  let checked: LongRunningWork[];
  let changed: number;

  beforeEach(() => {
    vi.useFakeTimers();
    fake = fakeAgents();
    checked = [];
    changed = 0;
    watch = new BackgroundWatch({
      agents: fake.agents,
      checked: (w) => checked.push(w),
      changed: () => changed++,
    });
  });

  afterEach(() => {
    watch.close();
    vi.useRealTimers();
  });

  it('checks at 30 and 60 minutes, and lists it from the first check', () => {
    expect(CHECK_EVERY_MS).toBe(30 * MIN);
    fake.set('pip', ['Review the change']);
    vi.advanceTimersByTime(30 * MIN - 1);
    expect(checked).toEqual([]);
    expect(watch.list()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(checked).toEqual([
      expect.objectContaining({ agentId: 'pip', runningMs: 30 * MIN, tasks: ['Review the change'] }),
    ]);
    expect(watch.list()).toEqual([expect.objectContaining({ agentId: 'pip', runningMs: 30 * MIN })]);
    vi.advanceTimersByTime(30 * MIN);
    expect(checked.map((w) => w.runningMs)).toEqual([30 * MIN, 60 * MIN]);
    expect(watch.list()[0]?.runningMs).toBe(60 * MIN);
    expect(changed).toBe(2);
  });

  it('a change in what runs keeps the same clock', () => {
    fake.set('pip', ['Review the change']);
    vi.advanceTimersByTime(20 * MIN);
    fake.set('pip', ['Review the change', 'Watch CI']);
    vi.advanceTimersByTime(10 * MIN);
    expect(checked).toEqual([
      expect.objectContaining({ runningMs: 30 * MIN, tasks: ['Review the change', 'Watch CI'] }),
    ]);
  });

  it('none after the work ends or is stopped, and it leaves the list', () => {
    fake.set('pip', ['Review the change']);
    vi.advanceTimersByTime(30 * MIN);
    expect(checked).toHaveLength(1);
    fake.set('pip', []); // Ended, or stopped: either way no tasks are left.
    expect(watch.list()).toEqual([]);
    expect(changed).toBe(2);
    vi.advanceTimersByTime(120 * MIN);
    expect(checked).toHaveLength(1);
  });

  it('work that ends before the first check is never checked or listed', () => {
    fake.set('pip', ['Review the change']);
    vi.advanceTimersByTime(10 * MIN);
    fake.set('pip', []);
    vi.advanceTimersByTime(60 * MIN);
    expect(checked).toEqual([]);
    expect(changed).toBe(0);
  });

  it('new work after that starts a fresh clock', () => {
    fake.set('pip', ['Review the change']);
    vi.advanceTimersByTime(40 * MIN);
    fake.set('pip', []);
    fake.set('pip', ['Watch CI']);
    vi.advanceTimersByTime(29 * MIN);
    expect(checked).toHaveLength(1);
    vi.advanceTimersByTime(MIN);
    expect(checked.at(-1)).toMatchObject({ runningMs: 30 * MIN, tasks: ['Watch CI'] });
  });

  it('after a sleep, one check with the time it has really run', () => {
    fake.set('pip', ['Review the change']);
    // The machine sleeps for 95 minutes: the clock moves on, timers don't. The first check fires at 125.
    vi.setSystemTime(Date.now() + 95 * MIN);
    vi.advanceTimersByTime(30 * MIN);
    expect(checked.map((w) => w.runningMs)).toEqual([120 * MIN]);
    vi.advanceTimersByTime(25 * MIN);
    expect(checked.map((w) => w.runningMs)).toEqual([120 * MIN, 150 * MIN]);
  });

  it('a listed row shows what runs now, not as of the last check', () => {
    fake.set('pip', ['Review the change', 'Watch CI']);
    vi.advanceTimersByTime(30 * MIN);
    const before = changed;
    fake.set('pip', ['Watch CI']);
    expect(changed).toBe(before + 1);
    expect(watch.list()[0]?.tasks).toEqual(['Watch CI']);
  });

  it("doesn't watch the majordomo's", () => {
    fake.set('major', ['Watch CI']);
    vi.advanceTimersByTime(90 * MIN);
    expect(checked).toEqual([]);
    expect(watch.list()).toEqual([]);
  });
});
