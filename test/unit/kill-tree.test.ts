import { execFileSync, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { killTree, killTreeSync } from '../../src/core/util/kill-tree';
import { descendants, parsePs, PS_ARGS, sameProcess, type ProcessInfo } from '../../src/core/util/processes';

const ps = () => parsePs(execFileSync('ps', PS_ARGS, { encoding: 'utf8' }));

/** Those of `procs` still running (a zombie's command line changes, so it doesn't count). */
const running = (procs: ProcessInfo[]) => {
  const now = new Map(ps().map((p) => [p.pid, p]));
  return procs.filter((p) => sameProcess(p, now.get(p.pid)));
};

/** Real processes, so only where ps and signals are (CI's Ubuntu, macOS). */
describe.skipIf(process.platform === 'win32')('killTree off Windows', () => {
  /** A shell with two `sleep 30` children; returns once both have exec'd. */
  const start = async (script: string) => {
    const child = spawn('sh', ['-c', script], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    let sleeps: ProcessInfo[] = [];
    for (let i = 0; i < 100 && sleeps.length < 2; i++) {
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
  }, 10_000);

  it('blocks until the tree has gone when quitting', async () => {
    const s = await start('trap "" TERM; sleep 30 & sleep 30; wait');
    killTreeSync(s.pid);
    expect(running(s.sleeps)).toEqual([]);
    await s.exited;
  }, 10_000);

  it('leaves alone a process given the pid since the scan', async () => {
    const s = await start('sleep 30 & sleep 30; wait');
    const [root] = ps().filter((p) => p.pid === s.pid);
    await killTree(s.pid, { ...root!, commandLine: 'something else' });
    expect(running(s.sleeps)).toHaveLength(2);
    await killTree(s.pid);
    await s.exited;
  });
});
