import { execFileSync, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { killTree, killTreeSync, taskkillRuns } from '../../src/core/util/kill-tree';
import {
  descendants,
  parsePs,
  PS_ARGS,
  sameProcess,
  windowsProcesses,
  type ProcessInfo,
} from '../../src/core/util/processes';
import { REAL_WORK_MS } from '../real-work';

const ps = () => parsePs(execFileSync('ps', PS_ARGS, { encoding: 'utf8' }));

/** Those of `procs` still running (a zombie's command line changes, so it doesn't count). */
const running = (procs: ProcessInfo[]) => {
  const now = new Map(ps().map((p) => [p.pid, p]));
  return procs.filter((p) => sameProcess(p, now.get(p.pid)));
};

/** Real processes, so only where ps and signals are (CI's Ubuntu, macOS). */
describe.skipIf(process.platform === 'win32')('killTree off Windows', { timeout: REAL_WORK_MS }, () => {
  /** A shell with two `sleep 30` children; returns once both have exec'd. */
  const start = async (script: string) => {
    const child = spawn('sh', ['-c', script], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    let sleeps: ProcessInfo[] = [];
    for (const end = Date.now() + REAL_WORK_MS; Date.now() < end && sleeps.length < 2;) {
      await new Promise((r) => setTimeout(r, 50));
      sleeps = descendants(child.pid!, ps()).filter((p) => p.commandLine === 'sleep 30');
    }
    expect(sleeps).toHaveLength(2);
    return { pid: child.pid!, exited, sleeps };
  };

  it('ends children of a process that leads no group, and resolves once they have gone', async () => {
    const s = await start('sleep 30 & sleep 30; wait');
    const at = Date.now();
    await killTree(s.pid);
    expect(Date.now() - at).toBeLessThan(2_000);
    expect(running(s.sleeps)).toEqual([]);
    await s.exited;
  });

  it('kills what ignores SIGTERM after the grace', async () => {
    const s = await start('trap "" TERM; sleep 30 & sleep 30; wait');
    await killTree(s.pid);
    expect(running(s.sleeps)).toEqual([]);
    await s.exited;
  });

  it('blocks until the tree has gone when quitting', async () => {
    const s = await start('trap "" TERM; sleep 30 & sleep 30; wait');
    killTreeSync(s.pid);
    expect(running(s.sleeps)).toEqual([]);
    await s.exited;
  });

  it('leaves alone a process given the pid since the scan', async () => {
    const s = await start('sleep 30 & sleep 30; wait');
    const [root] = ps().filter((p) => p.pid === s.pid);
    await killTree(s.pid, { ...root!, commandLine: 'something else' });
    expect(running(s.sleeps)).toHaveLength(2);
    await killTree(s.pid);
    await s.exited;
  });
});

describe('taskkill runs on Windows', () => {
  const p = (pid: number, ppid: number, startedAt: number): ProcessInfo => ({
    pid,
    ppid,
    startedAt,
    commandLine: `prog${pid}.exe`,
    executable: `C:\\prog${pid}.exe`,
  });
  const server = p(10, 1, 5_000);
  const own = p(11, 10, 5_100);

  it('ends a tree with /T when everything under the root by parent id is really its', () => {
    expect(taskkillRuns([10], [server, own, p(12, 11, 5_200)])).toEqual([['/pid', '10', '/T', '/F']]);
  });

  it('ends only the root and its own children, by pid, when a stranger has the root’s pid as its parent id', () => {
    // 20 started before the server: its parent was an earlier process Windows gave pid 10 to.
    const list = [server, own, p(20, 10, 2_000), p(21, 20, 2_100)];
    expect(taskkillRuns([10], list)).toEqual([['/pid', '10', '/pid', '11', '/F']]);
  });

  it('ends by pid what only Git Bash knows is under the root, which /T can’t reach', () => {
    // 12's Windows parent (8) has gone; Git Bash says 11 started it.
    const list = [server, own, { ...p(12, 11, 5_200), winPpid: 8 }, p(13, 12, 5_300)];
    expect(taskkillRuns([10], list)).toEqual([
      ['/pid', '10', '/pid', '11', '/pid', '12', '/pid', '13', '/F'],
    ]);
  });

  it('ends nothing for a root that has gone, or that is now another process', () => {
    expect(taskkillRuns([10], [own])).toEqual([]);
    expect(taskkillRuns([10], [server, own], { ...server, commandLine: 'other.exe' })).toEqual([]);
    expect(taskkillRuns([10], [server, own], server)).toEqual([['/pid', '10', '/T', '/F']]);
  });

  it('with no scan, still ends a pid the caller vouches for, but not one it only expects', () => {
    expect(taskkillRuns([10, 30], [])).toEqual([['/pid', '10', '/pid', '30', '/T', '/F']]);
    expect(taskkillRuns([10], [], server)).toEqual([]);
  });
});

/** Real processes, started here, so only on Windows (CI's Windows runner). */
describe.runIf(process.platform === 'win32')('killTree on Windows', { timeout: REAL_WORK_MS }, () => {
  const pidsOf = async (...pids: number[]) =>
    (await windowsProcesses(pids.map((pid) => `ProcessId=${pid}`).join(' OR '))).map((p) => p.pid);

  /** A node process with a node child; returns once the child shows. */
  const start = async () => {
    const script = `require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true });
    const exited = new Promise<void>((resolve) => parent.once('exit', () => resolve()));
    let child: number | undefined;
    for (let i = 0; i < 60 && child === undefined; i++) {
      await new Promise((r) => setTimeout(r, 250));
      child = (await windowsProcesses(`ParentProcessId=${parent.pid}`))[0]?.pid;
    }
    expect(child).toBeDefined();
    return { pid: parent.pid!, child: child!, exited };
  };

  it('ends the process and what it started', async () => {
    const s = await start();
    await killTree(s.pid);
    await s.exited;
    expect(await pidsOf(s.pid, s.child)).toEqual([]);
  });

  it('blocks until the tree has gone when quitting', async () => {
    const s = await start();
    killTreeSync(s.pid);
    await s.exited;
    expect(await pidsOf(s.pid, s.child)).toEqual([]);
  });

  it('leaves alone a process given the pid since the scan', async () => {
    const s = await start();
    const [root] = await windowsProcesses(`ProcessId=${s.pid}`);
    await killTree(s.pid, { ...root!, commandLine: 'something else' });
    expect((await pidsOf(s.pid, s.child)).sort()).toEqual([s.pid, s.child].sort());
    await killTree(s.pid, root);
    await s.exited;
    expect(await pidsOf(s.pid, s.child)).toEqual([]);
  });
});
