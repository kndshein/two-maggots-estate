// Real Git Bash processes, started here: Windows only (CI's Windows runner has Git).

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killTree } from '../../src/core/util/kill-tree';
import {
  descendants,
  orphansUnder,
  servingTasks,
  systemProcesses,
  windowsProcesses,
  type ProcessInfo,
} from '../../src/core/util/processes';
import { REAL_WORK_MS } from '../real-work';

const BASH = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';

describe.runIf(process.platform === 'win32' && existsSync(BASH))('Git Bash on Windows', () => {
  const started: ChildProcess[] = [];
  const servers: number[] = [];
  let dirs: string[] = [];

  afterEach(async () => {
    for (const c of started.splice(0)) if (c.pid) await killTree(c.pid);
    for (const pid of servers.splice(0)) {
      try {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {
        // Already gone.
      }
    }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
    // killTree scans the processes for real.
  }, REAL_WORK_MS);

  /**
   * An agent's worktree with a server and a script that runs it, as npx's is
   * run: Git Bash runs the script in a bash it starts from the shell running
   * the command (`bash -c`), so Windows gives that bash a parent that's gone.
   */
  const agentRun = () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-gitbash-')));
    dirs.push(base);
    const worktrees = join(base, 'worktrees');
    const wt = join(worktrees, 'r1', 'fern');
    mkdirSync(wt, { recursive: true });
    const ready = join(wt, 'ready.txt');
    const serve = join(wt, 'serve.js');
    writeFileSync(
      serve,
      `require('http').createServer().listen(0, '127.0.0.1', () => require('fs').writeFileSync(process.argv[2], String(process.pid)));`,
    );
    const script = join(wt, 'launch.sh');
    writeFileSync(
      script,
      `"$NODE" "${serve.replace(/\\/g, '/')}" "${ready.replace(/\\/g, '/')}"\necho ended\n`,
    );
    const command = `bash "${script.replace(/\\/g, '/')}" -c serve.config; echo done`;
    const shell = spawn(BASH, ['-c', command], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, NODE: process.execPath },
    });
    started.push(shell);
    return { worktrees, ready, command, shell: shell.pid! };
  };

  const until = async <T>(get: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> => {
    for (const end = Date.now() + REAL_WORK_MS; Date.now() < end;) {
      const got = await get();
      if (got !== undefined) return got;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Timed out waiting for ${what}`);
  };

  const serverUp = async (ready: string) => {
    const pid = await until(
      () =>
        existsSync(ready) && readFileSync(ready, 'utf8') ? Number(readFileSync(ready, 'utf8')) : undefined,
      'the server',
    );
    servers.push(pid);
    return pid;
  };

  const pids = (list: ProcessInfo[]) => list.map((p) => p.pid);

  it(
    'leaves a run alone while its shell runs, and stops it once the shell has gone',
    async () => {
      const r = agentRun();
      const server = await serverUp(r.ready);
      const list = await windowsProcesses();
      expect(pids(descendants(r.shell, list))).toContain(server);
      expect(orphansUnder(r.worktrees, list)).toEqual([]);

      execFileSync('taskkill', ['/pid', String(r.shell), '/F'], { stdio: 'ignore', windowsHide: true });
      const orphans = await until(async () => {
        const found = orphansUnder(r.worktrees, await windowsProcesses());
        return found.length ? found : undefined;
      }, 'the run to be left');
      expect(orphans).toHaveLength(1);
      const root = orphans[0]!;
      expect(root.commandLine).toContain('launch.sh');
      expect(pids(descendants(root.pid, await windowsProcesses()))).toContain(server);

      await killTree(root.pid, root);
      const left = await windowsProcesses(`ProcessId=${server} OR ProcessId=${root.pid}`);
      expect(left).toEqual([]);
    },
    REAL_WORK_MS,
  );

  it(
    'finds a server Git Bash started as the command’s, under the session that runs it',
    async () => {
      const r = agentRun();
      await serverUp(r.ready);
      const found = servingTasks(
        [{ id: 'serve', command: r.command }],
        process.pid,
        await windowsProcesses(),
        await systemProcesses.listening(),
      );
      expect([...found.keys()]).toEqual(['serve']);
    },
    REAL_WORK_MS,
  );
});
