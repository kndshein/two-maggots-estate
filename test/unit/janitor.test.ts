import { describe, expect, it, vi } from 'vitest';
import { Janitor } from '../../src/core/dev/janitor';
import { descendants, type ProcessInfo } from '../../src/core/util/processes';
import type { Agent } from '../../src/shared/models';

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
      { pid: 10, ppid: 2, commandLine: 'cmd.exe /d /s /c npm run dev' },
      { pid: 11, ppid: 10, commandLine: `node ${WT}\\r1\\pip\\node_modules\\astro\\astro.js dev` },
      { pid: 20, ppid: 1, commandLine: 'C:\\Estate\\Two Maggots Estate.exe' },
      { pid: 21, ppid: 20, commandLine: `node ${WT}\\r1\\pip\\node_modules\\vite\\vite.js` },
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

  it('tells only the majordomo about an archived agent’s, and says what wouldn’t stop', async () => {
    const t = setup([{ pid: 30, ppid: 2, commandLine: `node ${WT}\\r1\\moss\\server.js` }], {
      stubborn: [30],
    });
    await t.janitor.sweep();
    expect(t.reports).toEqual([
      [null, expect.stringMatching(/^Couldn't stop PID 30 .*from Moss's worktree.*Stop it .+\.$/)],
    ]);
  });

  it('does nothing when nothing was left', async () => {
    const t = setup([{ pid: 1, ppid: 0, commandLine: 'System' }]);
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
    t.add({ pid: 40, ppid: 2, commandLine: `node ${WT}\\r1\\pip\\x.js` });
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
