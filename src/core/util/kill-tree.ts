// Ends a process and everything it started. A shell's children (a dev server
// under `npm run dev`, say) outlive a plain kill of the shell, and on Windows
// they keep the worktree's files locked.

import { execFile, execFileSync } from 'node:child_process';
import {
  byParentId,
  descendants,
  parsePs,
  PS_ARGS,
  sameProcess,
  windowsProcesses,
  windowsProcessesSync,
  type ProcessInfo,
} from './processes';

/** How long a tree gets after SIGTERM before SIGKILL, off Windows. */
const TERM_GRACE_MS = 2_000;
/** How long SIGKILL gets to take effect. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 100;

function psSync(): ProcessInfo[] {
  try {
    return parsePs(execFileSync('ps', PS_ARGS, { encoding: 'utf8', timeout: 5_000 }));
  } catch {
    return [];
  }
}

function ps(): Promise<ProcessInfo[]> {
  return new Promise((resolve) => {
    execFile('ps', PS_ARGS, { timeout: 5_000 }, (_err, stdout) =>
      resolve(parsePs(typeof stdout === 'string' ? stdout : '')),
    );
  });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Those still running as the same process, not another given the pid since. */
function stillRunning(tree: ProcessInfo[], list: ProcessInfo[]): ProcessInfo[] {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  return tree.filter((p) => sameProcess(p, byPid.get(p.pid)));
}

/**
 * The tree to end: the root (if it's still `expected`) and every process
 * under it. Empty when the pid now names another process.
 */
function treeOf(pid: number, list: ProcessInfo[], expected?: ProcessInfo): ProcessInfo[] {
  // ps failed: still signal a pid the caller vouches for (its own child), group and all.
  if (list.length === 0) return expected ? [] : [{ pid, ppid: 0, commandLine: '', executable: '' }];
  const root = list.find((p) => p.pid === pid);
  if (expected && !sameProcess(expected, root)) return [];
  return [...(root ? [root] : []), ...descendants(pid, list)];
}

/**
 * Signals each process, and the root's process group while the root is among
 * them: the group reaches what was started detached under it (dev servers),
 * including anything forked after the list was taken. Once the root has gone
 * its pid could lead someone else's group.
 */
function signal(roots: number[], procs: ProcessInfo[], sig: NodeJS.Signals): void {
  for (const root of roots) {
    if (!procs.some((p) => p.pid === root)) continue;
    try {
      process.kill(-root, sig);
    } catch {
      // Not a group leader, or the group is empty.
    }
  }
  for (const p of procs) {
    try {
      process.kill(p.pid, sig);
    } catch {
      // Already gone.
    }
  }
}

const pidArgs = (pids: number[]) => pids.flatMap((pid) => ['/pid', String(pid)]);

/**
 * The taskkill runs that end these trees on Windows, given a scan. taskkill
 * /T follows Windows' parent ids, so it would also end a stranger whose parent
 * id is a pid Windows reused for the root or one under it, and miss what only
 * Git Bash knows is under it (repairGitBashParents): when /T would reach
 * other processes than those really under the root, those are ended each by
 * pid, and what starts under them after the scan is missed. Otherwise /T,
 * which also reaches what started since the scan.
 */
export function taskkillRuns(pids: number[], list: ProcessInfo[], expected?: ProcessInfo): string[][] {
  const whole: number[] = [];
  const each: number[] = [];
  for (const pid of pids) {
    if (list.length === 0) {
      // The scan failed: still end a pid the caller vouches for (its own running child), tree and all.
      if (!expected) whole.push(pid);
      continue;
    }
    const root = list.find((p) => p.pid === pid);
    // Gone (taskkill /T can't follow a root that's gone either), or now another process.
    if (!root || (expected && !sameProcess(expected, root))) continue;
    const tree = descendants(pid, list).map((p) => p.pid);
    const reach = byParentId(pid, list);
    if (reach.length === tree.length && reach.every((p) => tree.includes(p))) whole.push(pid);
    else each.push(pid, ...tree);
  }
  return [
    ...(whole.length ? [[...pidArgs(whole), '/T', '/F']] : []),
    ...(each.length ? [[...pidArgs(each), '/F']] : []),
  ];
}

/**
 * As killTree for each pid, blocking until all the trees have gone: for
 * quitting, when nothing async will run. The trees are signalled together, so
 * they share one grace period.
 */
let tickScan: ProcessInfo[] | undefined;

/**
 * One blocking scan for every killTreeSync in the same run of code (closing
 * each terminal, then the dev servers, at quit): each takes most of a second.
 * The trees are apart, so ending one doesn't change what the scan says of the
 * next. One started after the scan would be missing from it and left running,
 * but nothing starts a process and ends it in the same run of code.
 */
function scanThisTick(): ProcessInfo[] {
  if (!tickScan) {
    tickScan = windowsProcessesSync();
    setImmediate(() => (tickScan = undefined));
  }
  return tickScan;
}

export function killTreeSync(...pids: number[]): void {
  if (pids.length === 0) return;
  if (process.platform === 'win32') {
    for (const args of taskkillRuns(pids, scanThisTick())) {
      try {
        execFileSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
      } catch {
        // Some or all already gone; taskkill still ends the rest.
      }
    }
    return;
  }
  const waitGone = (procs: ProcessInfo[], ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = stillRunning(procs, psSync());
      if (left.length === 0 || Date.now() >= deadline) return left;
      sleepSync(POLL_MS);
    }
  };
  const list = psSync();
  const trees = pids.flatMap((pid) => treeOf(pid, list));
  if (trees.length === 0) return;
  signal(pids, trees, 'SIGTERM');
  const left = waitGone(trees, TERM_GRACE_MS);
  if (left.length === 0) return;
  signal(pids, left, 'SIGKILL');
  waitGone(left, KILL_WAIT_MS);
}

/**
 * Ends the tree and resolves once it has gone (or SIGKILL has had its
 * chance), so a scan or a port check straight after sees it gone. Given
 * `expected`, it leaves alone a process that has since been given the pid.
 */
export async function killTree(pid: number, expected?: ProcessInfo): Promise<void> {
  if (process.platform === 'win32') {
    for (const args of taskkillRuns([pid], await windowsProcesses(), expected)) {
      await new Promise<void>((resolve) => {
        execFile('taskkill', args, { windowsHide: true }, () => resolve());
      });
    }
    return;
  }
  const waitGone = async (procs: ProcessInfo[], ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = stillRunning(procs, await ps());
      if (left.length === 0 || Date.now() >= deadline) return left;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };
  const tree = treeOf(pid, await ps(), expected);
  if (tree.length === 0) return;
  signal([pid], tree, 'SIGTERM');
  const left = await waitGone(tree, TERM_GRACE_MS);
  if (left.length === 0) return;
  signal([pid], left, 'SIGKILL');
  await waitGone(left, KILL_WAIT_MS);
}
