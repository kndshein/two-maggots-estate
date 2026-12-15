import { describe, expect, it, vi } from 'vitest';
import { Janitor } from '../../src/core/dev/janitor';
import { descendants, MAY_STILL_HOLD, type ProcessInfo } from '../../src/core/util/processes';
import type { Agent } from '../../src/shared/models';
import { proc } from '../fakes/fake-processes';

const WT = 'C:\\data\\worktrees';
const pip = {
  id: 'a',
  name: 'Pip',
  worktreePath: `${WT}\\r1\\pip`,
  repoWorktrees: [] as Agent['repoWorktrees'],
} as Agent;
const old = {
  id: 'b',
  name: 'Moss',
  worktreePath: `${WT}\\r1\\moss`,
  repoWorktrees: [] as Agent['repoWorktrees'],
  archivedAt: 5,
} as Agent;

function setup(initial: ProcessInfo[], opts: { stubborn?: number[] } = {}) {
  let list = [...initial];
  const reports: Array<[string | null, string]> = [];
  const scans: Array<() => void> = [];
  let hold = false;
  const kill = vi.fn((pid: number) => {
    if (opts.stubborn?.includes(pid)) return Promise.resolve();
    const gone = new Set([pid, ...descendants(pid, list).map((d) => d.pid)]);
    list = list.filter((p) => !gone.has(p.pid));
    return Promise.resolve();
  });
  const janitor = new Janitor({
    scanner: {
      // A held scan answers with what ran when it was asked for.
      list: () => {
        const now = [...list];
        return hold ? new Promise((r) => scans.push(() => r(now))) : Promise.resolve(now);
      },
      portOwners: () => Promise.resolve([]),
      listening: () => Promise.resolve([]),
    },
    worktreesDir: WT,
    agents: () => [pip, old],
    report: (id, text) => void reports.push([id, text]),
    kill,
  });
  return {
    janitor,
    kill,
    reports,
    scans,
    hold: (on: boolean) => (hold = on),
    add: (p: ProcessInfo) => list.push(p),
  };
}

describe('Janitor', () => {
  it('stops what an agent left running, from the top of its chain, and tells whose it was', async () => {
    const t = setup([
      proc(10, 2, 'cmd.exe /d /s /c npm run dev'),
      proc(11, 10, `node ${WT}\\r1\\pip\\node_modules\\astro\\astro.js dev`),
      proc(20, 1, 'C:\\Estate\\Two Maggots Estate.exe'),
      proc(21, 20, `node ${WT}\\r1\\pip\\node_modules\\vite\\vite.js`),
    ]);
    await t.janitor.sweep();
    expect(t.kill.mock.calls.map((c) => c[0])).toEqual([10]);
    expect(t.reports).toEqual([
      [
        'a',
        "Stopped PID 10 (cmd.exe /d /s /c npm run dev), left running from Pip's worktree after what started it ended.",
      ],
    ]);
  });

  it('tells only the majordomo about an archived agent’s, and says what wouldn’t stop without asking anyone to stop it', async () => {
    const t = setup([proc(30, 2, `node ${WT}\\r1\\moss\\server.js`)], {
      stubborn: [30],
    });
    await t.janitor.sweep();
    expect(t.reports).toEqual([
      [
        null,
        `Couldn't stop PID 30 (node ${WT}\\r1\\moss\\server.js), left running from Moss's worktree after what started it ended. ${MAY_STILL_HOLD}`,
      ],
    ]);
  });

  it('leaves a leftover alone when it can’t know it again, and one under a parent pid Windows reused', async () => {
    const t = setup([
      // Its start time can't be read.
      { ...proc(30, 2, `node ${WT}\\r1\\pip\\a.js`), startedAt: undefined },
      // Started by the app, which still runs; the stranger under pid 50 started before it.
      proc(50, 1, 'C:\\Estate\\Two Maggots Estate.exe', 9_000),
      proc(51, 50, `node ${WT}\\r1\\pip\\vite.js`, 9_100),
      proc(60, 50, `node ${WT}\\r1\\pip\\server.js`, 2_000),
    ]);
    await t.janitor.sweep();
    // 60's parent is gone (the pid now names the app): it's a leftover, but 51 still runs under the app.
    expect(t.kill.mock.calls.map((c) => c[0])).toEqual([60]);
  });

  it('does nothing when nothing was left', async () => {
    const t = setup([proc(1, 0, 'System')]);
    await t.janitor.sweep();
    expect(t.kill).not.toHaveBeenCalled();
    expect(t.reports).toEqual([]);
  });

  it('asked during a sweep, runs one more after it, shared by everyone who asked meanwhile', async () => {
    const t = setup([]);
    t.hold(true);
    const first = t.janitor.sweep();
    const second = t.janitor.sweep();
    const third = t.janitor.sweep();
    expect(t.scans).toHaveLength(1);
    // Left after the first sweep looked: only a later one can see it.
    t.add(proc(40, 2, `node ${WT}\\r1\\pip\\x.js`));
    t.scans[0]!();
    await first;
    expect(t.kill).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(t.scans).toHaveLength(2));
    t.hold(false);
    t.scans[1]!();
    await Promise.all([second, third]);
    expect(t.kill.mock.calls.map((c) => c[0])).toEqual([40]);
    expect(t.scans).toHaveLength(2);
  });
});
