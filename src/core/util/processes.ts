// Looks at other processes on this machine: when a port clashes, at the
// cleanup moments, and while an agent waits on a command (to tell a server from
// work it waits on: see agents/waits.ts). A scan is costly on Windows, so
// nothing else does it on a repeating timer.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentWorktrees, type Agent } from '../../shared/models';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /**
   * The parent id Windows records, where `ppid` was set from Git Bash's own
   * records instead (repairGitBashParents): taskkill /T follows this one.
   */
  winPpid?: number;
  /** Epoch ms: exact on Windows; off Windows, worked out from ps's elapsed seconds. */
  startedAt?: number;
  commandLine: string;
  /** The program's path: Windows' own record of it; off Windows, the command line's first word. '' if unknown. */
  executable: string;
}

/** Ends a process tree; given the process as scanned, only if its pid still names it. */
export type KillTree = (pid: number, expected?: ProcessInfo) => Promise<void>;

/** A process listening on a TCP port. */
export interface Listener {
  pid: number;
  /** Epoch ms when it started listening, rounded down to the second: Windows only. */
  since?: number;
}

export interface ProcessScanner {
  list(): Promise<ProcessInfo[]>;
  /** Pids listening on this TCP port on this machine. */
  portOwners(port: number): Promise<number[]>;
  /** What listens on any TCP port on this machine. */
  listening(): Promise<Listener[]>;
}

const SCAN_TIMEOUT_MS = 15_000;

function run(file: string, args: string[], timeout = SCAN_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 }, (_err, stdout) =>
      resolve(typeof stdout === 'string' ? stdout : ''),
    );
  });
}

function powershell(script: string): Promise<string> {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
}

interface CimProcess {
  ProcessId: number;
  ParentProcessId: number;
  CommandLine: string | null;
  ExecutablePath?: string | null;
  Started: string | null;
}

export function parseWindowsProcesses(json: string): ProcessInfo[] {
  if (!json.trim()) return [];
  const raw = JSON.parse(json) as CimProcess | CimProcess[];
  return (Array.isArray(raw) ? raw : [raw]).map((p) => {
    const started = p.Started ? Date.parse(p.Started) : NaN;
    return {
      pid: p.ProcessId,
      ppid: p.ParentProcessId,
      ...(Number.isFinite(started) ? { startedAt: started } : {}),
      commandLine: p.CommandLine ?? '',
      executable: p.ExecutablePath ?? '',
    };
  });
}

/** ps's etime, `[[dd-]hh:]mm:ss`, in seconds. */
function etimeSeconds(etime: string): number {
  const [days, clock] = etime.includes('-') ? etime.split('-') : ['0', etime];
  const parts = (clock ?? '').split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, s] = parts as [number, number, number];
  return Number(days) * 86_400 + h * 3_600 + m * 60 + s;
}

/** Linux and macOS both have etime. -ww: with no terminal, macOS's ps cuts command lines at 79 columns. */
export const PS_ARGS = ['-A', '-ww', '-o', 'pid=,ppid=,etime=,args='];

/**
 * What to say when a process the app started (and has checked is still that
 * one) won't stop.
 */
export const STOP_IT_YOURSELF =
  process.platform === 'win32'
    ? 'Stop it in Task Manager.'
    : process.platform === 'darwin'
      ? 'Stop it in Activity Monitor.'
      : 'Stop it with kill.';

/**
 * What to say when a process the app only took for one left behind won't
 * stop: the person isn't asked to stop what may not be the app's.
 */
export const MAY_STILL_HOLD = 'It may still hold files or a port.';

/** Output of `ps` with PS_ARGS. */
export function parsePs(out: string, now = Date.now()): ProcessInfo[] {
  const list: ProcessInfo[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line);
    if (m) {
      const commandLine = m[4]!.trim();
      list.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        startedAt: now - etimeSeconds(m[3]!) * 1000,
        commandLine,
        executable: programOf(commandLine).exe,
      });
    }
  }
  return list;
}

const windowsScan = (filter?: string) =>
  `Get-CimInstance Win32_Process${filter ? ` -Filter "${filter}"` : ''} | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,@{n='Started';e={if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') }}} | ConvertTo-Json -Compress`;

function parseOrNone(json: string): ProcessInfo[] {
  try {
    return parseWindowsProcesses(json);
  } catch {
    return [];
  }
}

/**
 * Processes on Windows, all or those `filter` (a WQL condition) picks. Empty
 * if the scan failed. A whole scan has Git Bash's parents repaired
 * (repairGitBashParents). The blocking scan at quit is left as it is: ME-206
 * is changing how quitting scans.
 */
export async function windowsProcesses(filter?: string): Promise<ProcessInfo[]> {
  const list = parseOrNone(await powershell(windowsScan(filter)));
  return filter ? list : repairGitBashParents(list, await msysScans(list));
}

/** A row of Git Bash's `ps -a -l`. Its pids are Git Bash's own; `winpid` is Windows'. */
export interface MsysProcess {
  pid: number;
  ppid: number;
  winpid: number;
}

/** Output of Git Bash's `ps -a -l`. Cygwin's ps puts a status letter before some rows. */
export function parseMsysPs(out: string): MsysProcess[] {
  return out.split('\n').flatMap((line) => {
    const m = /^\s*(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), winpid: Number(m[3]) }] : [];
  });
}

const MSYS_PS_TIMEOUT_MS = 5_000;
const msysDirs = new Map<string, boolean>();

/** Whether a program is Git Bash's (MSYS2's) own, beside its msys-2.0.dll and ps.exe. */
function isMsysDir(dir: string): boolean {
  const key = dir.toLowerCase();
  let is = msysDirs.get(key);
  if (is === undefined) {
    is = existsSync(join(dir, 'msys-2.0.dll')) && existsSync(join(dir, 'ps.exe'));
    msysDirs.set(key, is);
  }
  return is;
}

/** A parent id that names no process, or one started after the child. */
function parentLooksGone(p: ProcessInfo, byPid: Map<number, ProcessInfo>): boolean {
  const parent = byPid.get(p.ppid);
  return !parent || (p.startedAt !== undefined && parent.startedAt !== undefined && !isChildOf(p, parent));
}

/**
 * Git Bash's ps for each install with a process whose parent looks gone: the
 * only ones repairGitBashParents could change. One per install, since each
 * numbers its own processes. A ps that fails or times out repairs nothing.
 */
async function msysScans(list: ProcessInfo[]): Promise<MsysProcess[][]> {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const dirs = new Map<string, string>();
  for (const p of list) {
    if (!p.executable || !parentLooksGone(p, byPid)) continue;
    const dir = dirname(p.executable);
    if (isMsysDir(dir)) dirs.set(dir.toLowerCase(), dir);
  }
  const outs = await Promise.all(
    [...dirs.values()].map((dir) => run(join(dir, 'ps.exe'), ['-a', '-l'], MSYS_PS_TIMEOUT_MS)),
  );
  return outs.map(parseMsysPs);
}

/**
 * Git Bash runs a program in a process it starts and then leaves, so Windows
 * gives the program a parent id that names nothing (the bash running an npx
 * script, under the shell an agent's command runs in, say). Git Bash keeps
 * the real parent: a process whose parent looks gone gets it, where that
 * parent is in the scan and started before it. Windows' id stays as
 * `winPpid`, which taskkill /T follows.
 */
export function repairGitBashParents(list: ProcessInfo[], installs: MsysProcess[][]): ProcessInfo[] {
  if (!installs.some((rows) => rows.length)) return list;
  const byPid = new Map(list.map((p) => [p.pid, p]));
  // Windows pids are the machine's, so they find the install; its own pids are looked up only in it.
  const rowOf = new Map<number, { row: MsysProcess; install: Map<number, MsysProcess> }>();
  for (const rows of installs) {
    const install = new Map(rows.map((m) => [m.pid, m]));
    for (const row of rows) rowOf.set(row.winpid, { row, install });
  }
  return list.map((p) => {
    if (!parentLooksGone(p, byPid)) return p;
    const own = rowOf.get(p.pid);
    // 1: its parent isn't Git Bash's, or has gone.
    const parentRow = own && own.row.ppid !== 1 ? own.install.get(own.row.ppid) : undefined;
    const parent = parentRow && byPid.get(parentRow.winpid);
    if (!parent) return p;
    const repaired = { ...p, ppid: parent.pid, winPpid: p.ppid };
    return isChildOf(repaired, parent) ? repaired : p;
  });
}

/** Every process on Windows, blocking: for quitting, when nothing async will run. Empty if the scan failed. */
export function windowsProcessesSync(): ProcessInfo[] {
  try {
    return parseOrNone(
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScan()], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    return [];
  }
}

/** One process on Windows, as `list` shows it. */
export async function windowsProcess(pid: number): Promise<ProcessInfo | undefined> {
  return (await windowsProcesses(`ProcessId=${pid}`))[0];
}

export const systemProcesses: ProcessScanner = {
  async list() {
    const found = process.platform === 'win32' ? await windowsProcesses() : parsePs(await run('ps', PS_ARGS));
    // This app is always among them: none means the scan failed, not that nothing runs.
    if (!found.length) throw new Error('Could not list the processes on this machine.');
    return found;
  },
  portOwners: async (port) => [...new Set((await listeners(port)).map((l) => l.pid))],
  async listening() {
    const found = await listeners();
    // Windows itself always listens on some: none means the scan failed, not that nothing does.
    if (process.platform === 'win32' && !found.length) throw new Error('Could not tell what listens.');
    return found;
  },
};

/** What listens on TCP: on `port`, or on any port. */
async function listeners(port?: number): Promise<Listener[]> {
  if (process.platform === 'win32') {
    return parseListeners(
      await powershell(
        `Get-NetTCPConnection -State Listen${port === undefined ? '' : ` -LocalPort ${port}`} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.OwningProcess) $(if ($_.CreationTime) { $_.CreationTime.ToUniversalTime().ToString('o') })" }`,
      ),
    );
  }
  const out = await run('lsof', [
    '-nP',
    port === undefined ? '-iTCP' : `-iTCP:${port}`,
    '-sTCP:LISTEN',
    '-t',
  ]);
  return parseListeners(out);
}

/** Lines of a pid and, where the machine tells, when it started listening. */
export function parseListeners(out: string): Listener[] {
  return out.split('\n').flatMap((line) => {
    const [id, at] = line.trim().split(/\s+/);
    const pid = Number(id);
    const since = at ? Date.parse(at) : NaN;
    if (!Number.isInteger(pid) || pid <= 0) return [];
    return [{ pid, ...(Number.isFinite(since) ? { since } : {}) }];
  });
}

/**
 * Test runners start servers of their own while they run, but the agent waits
 * on their result: they're never servers.
 */
const TEST_RUNNER =
  /\b(vitest|jest|playwright|cypress|mocha|pytest|karma)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|e2e)\b/i;

/** A command line reduced to letters and digits: shells quote and escape a command differently. */
const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The tasks that are servers: a command whose process (found under the
 * session's CLI by its command line), or anything it started, listens on a TCP
 * port. A server runs until stopped, so nobody waits on it to end. Each with
 * the earliest it can have started listening (epoch ms): that moment where the
 * machine tells, else when the listening process started (0 if even that's unknown).
 */
export function servingTasks(
  tasks: ReadonlyArray<{ id: string; command?: string }>,
  cliPid: number,
  list: ProcessInfo[],
  listening: readonly Listener[],
): Map<string, number> {
  const under = descendants(cliPid, list);
  const wants = new Map(
    tasks.flatMap((t) => {
      const want = t.command && !TEST_RUNNER.test(t.command) ? bare(t.command) : '';
      // Too short to tell apart from other command lines.
      return want.length < 4 ? [] : [[t.id, want] as const];
    }),
  );
  // Each process is the longest command it shows: `npm run dev:api`'s, not `npm run dev`'s too.
  const owner = new Map<number, string>();
  for (const p of under) {
    const line = bare(p.commandLine);
    let best: [string, number] | undefined;
    for (const [id, want] of wants)
      if (line.includes(want) && want.length > (best?.[1] ?? 0)) best = [id, want.length];
    if (best) owner.set(p.pid, best[0]);
  }
  const started = new Map(list.map((p) => [p.pid, p.startedAt]));
  const found = new Map<string, number>();
  for (const id of wants.keys()) {
    const runs = under.filter((p) => owner.get(p.pid) === id);
    const pids = new Set(runs.map((p) => p.pid));
    // The topmost of them: what's under it is the command's too.
    const tops = runs.filter((p) => !pids.has(p.ppid));
    const its = new Set(tops.flatMap((p) => [p.pid, ...descendants(p.pid, list).map((d) => d.pid)]));
    const since = listening.filter((l) => its.has(l.pid)).map((l) => l.since ?? started.get(l.pid) ?? 0);
    if (since.length) found.set(id, Math.min(...since));
  }
  return found;
}

/**
 * Off Windows a start time is now minus ps's whole elapsed seconds; a child
 * can't really start before its parent there (orphans move to a reaper), so
 * the slack only allows for that rounding.
 */
const PARENT_START_SLACK_MS = process.platform === 'win32' ? 0 : 1_000;

/**
 * Whether `child` was started by `parent`. Windows keeps the pid of a parent
 * that has ended as the child's parent id, and may give that pid to a new
 * process: one that started after the child isn't its parent. With either
 * start unknown, nothing says the pid wasn't reused.
 */
export function isChildOf(child: ProcessInfo, parent: ProcessInfo): boolean {
  return (
    child.ppid === parent.pid &&
    child.pid !== parent.pid &&
    child.startedAt !== undefined &&
    parent.startedAt !== undefined &&
    child.startedAt >= parent.startedAt - PARENT_START_SLACK_MS
  );
}

/** Every process started by `p`, at any depth (isChildOf). */
function under(p: ProcessInfo, list: ProcessInfo[]): ProcessInfo[] {
  const byParent = new Map<number, ProcessInfo[]>();
  for (const c of list) byParent.set(c.ppid, [...(byParent.get(c.ppid) ?? []), c]);
  const found: ProcessInfo[] = [];
  const seen = new Set<number>([p.pid]);
  const walk = (parent: ProcessInfo) => {
    for (const child of byParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || !isChildOf(child, parent)) continue;
      seen.add(child.pid);
      found.push(child);
      walk(child);
    }
  };
  walk(p);
  return found;
}

/** Every process started under `pid`, at any depth; none if `pid` isn't in the list. */
export function descendants(pid: number, list: ProcessInfo[]): ProcessInfo[] {
  const root = list.find((p) => p.pid === pid);
  return root ? under(root, list) : [];
}

/**
 * What a process that has ended started, at any depth: those whose parent id
 * is its pid and that started while it ran (`from` to `to`, epoch ms), and
 * everything under them. Its pid may name another process by now.
 */
export function startedWhileRunning(
  pid: number,
  from: number,
  to: number,
  list: ProcessInfo[],
): ProcessInfo[] {
  const ended = { pid, ppid: 0, startedAt: from, commandLine: '', executable: '' };
  return list
    .filter((c) => isChildOf(c, ended) && c.startedAt! <= to + PARENT_START_SLACK_MS)
    .flatMap((c) => [c, ...under(c, list)]);
}

/**
 * Every process whose Windows parent id leads to `pid`, whether or not the
 * parent is really its parent: what taskkill /T ends.
 */
export function byParentId(pid: number, list: ProcessInfo[]): number[] {
  const found = new Set<number>([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of list)
      if (!found.has(p.pid) && found.has(p.winPpid ?? p.ppid)) {
        found.add(p.pid);
        grew = true;
      }
  }
  found.delete(pid);
  return [...found];
}

const norm = (s: string) => s.replace(/\\+/g, '/').toLowerCase();

/** Whether the process's command line names a path inside `dir`. */
export function runsFrom(p: ProcessInfo, dir: string): boolean {
  const d = norm(dir).replace(/\/$/, '');
  return d.length > 0 && norm(p.commandLine).includes(`${d}/`);
}

/** Whether the process runs from any of the agent's worktrees (agentWorktrees). */
export function runsFromAgent(p: ProcessInfo, agent: Pick<Agent, 'worktreePath' | 'repoWorktrees'>): boolean {
  return agentWorktrees(agent).some((dir) => runsFrom(p, dir));
}

/**
 * Whether the text names something below a room/agent/ folder under
 * `worktreesDir` (both slugs), not just that folder: a file in a repo room
 * agent's worktree, or a workspace agent's worktree of an attached repo.
 */
export function namesInside(text: string, worktreesDir: string): boolean {
  const d = `${norm(worktreesDir).replace(/\/$/, '')}/`;
  const t = norm(text);
  for (let i = t.indexOf(d); i !== -1; i = t.indexOf(d, i + 1)) {
    if (/^[^/\s"']+\/[^/\s"']+\/[^\s"']/.test(t.slice(i + d.length))) return true;
  }
  return false;
}

/** The program as the command line names it, its path with forward slashes, its file name (lower-cased), and the rest. */
function programOf(commandLine: string): { exe: string; path: string; name: string; args: string } {
  const cmd = commandLine.trim();
  const quoted = /^"([^"]+)"/.exec(cmd);
  const exe = quoted?.[1] ?? cmd.split(/\s+/)[0] ?? '';
  const args = cmd.slice(quoted ? quoted[0].length : exe.length);
  const path = exe.replace(/\\/g, '/');
  return { exe, path, name: path.slice(path.lastIndexOf('/') + 1).toLowerCase(), args };
}

/** Programs that run the script they're given. */
const RUNTIME = /^(node|nodejs|bun|deno|python[\d.]*w?|py|ruby|php)(\.exe)?$/;

/**
 * Whether it runs code from an agent's worktree: its program is there, or it's
 * a runtime given a path there. An editor opened on a file or folder there
 * (whose terminals are the person's) isn't.
 */
function runsInside(p: ProcessInfo, worktreesDir: string): boolean {
  if (!namesInside(p.commandLine, worktreesDir)) return false;
  const { path, name } = programOf(p.commandLine);
  return RUNTIME.test(name) || namesInside(path, worktreesDir);
}

/**
 * Shells running one command, and npm: what stands between a dev server and
 * whoever started it. An interactive shell (a person's terminal) isn't one,
 * so the walk never climbs into it and kills the person's other work.
 */
function isLauncher(p: ProcessInfo): boolean {
  const { name, args } = programOf(p.commandLine);
  if (/^cmd(\.exe)?$/.test(name)) return /(^|\s)\/c(\s|"|$)/i.test(args);
  if (/^(powershell|pwsh)(\.exe)?$/.test(name))
    // -NoExit keeps it open for a person after the command (VS Code's terminal, say).
    return (
      /(^|\s)-(c|command|ec|encodedcommand|f|file)(\s|$)/i.test(args) && !/(^|\s)-noexit(\s|$)/i.test(args)
    );
  if (/^(bash|sh|zsh|dash)(\.exe)?$/.test(name)) return runsOneCommand(args);
  // Off Windows ps shows the title npm gives itself ("npm run dev"), not node and npm-cli.js.
  return (
    /^(npm|npx|pnpm|yarn)(\.cmd)?$/.test(name) ||
    /[\\/](npm-cli|npx-cli|pnpm|yarn)\.c?js\b/i.test(p.commandLine)
  );
}

/** Options of bash and sh that take the next word as their value: -o pipefail, -eo pipefail. */
const SHELL_OPTION_VALUE = /^([-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/;

/** The words of a command line's arguments, each quoted one (a path with a space, say) as one. */
function words(args: string): string[] {
  return [...args.matchAll(/"[^"]*"|'[^']*'|[^\s"']+/g)].map((m) => m[0]);
}

/**
 * Whether a Unix shell given these arguments runs one command (-c) or a
 * script, and ends: only its own options, before the first word that isn't
 * one, count. After that come the script's or command's (`-c config`, say).
 * With neither it's interactive: a person's terminal.
 */
function runsOneCommand(args: string): boolean {
  const ws = words(args);
  // -s: the commands come from its input, and the words after are their arguments.
  let fromInput = false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    // `-` ends the options, but the commands still come from its input.
    if (w === '-') return false;
    if (w === '--') return !fromInput && i + 1 < ws.length;
    if (/^-[a-zA-Z]+$/.test(w) && w.includes('c')) return true;
    if (SHELL_OPTION_VALUE.test(w)) {
      i++;
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(w)) {
      fromInput ||= w.includes('s');
      continue;
    }
    if (/^(--[a-z-]+|\+[a-zA-Z]+)$/.test(w)) continue;
    return !fromInput;
  }
  return false;
}

/**
 * Where an orphan is moved off Windows: init (pid 1), launchd, or a systemd
 * --user subreaper. Having one of those as its parent says nothing still runs it.
 */
function isReaper(p: ProcessInfo): boolean {
  return p.pid === 1 || /^(launchd|systemd|init)$/.test(programOf(p.commandLine).name);
}

/**
 * Processes run from an agent's worktree that nothing of the app (or the
 * person) still runs: walking up through the shells and npm that started
 * them, the chain ends at a parent that's gone. Returns the top of each such
 * chain, so killing its tree stops the whole thing. A parent id that names
 * a process started later counts as gone; with either start unknown, nothing
 * says the parent has gone, so it still runs the child. A top the app can't
 * tell from a process given its pid later (sameProcess) isn't returned.
 */
export function orphansUnder(worktreesDir: string, list: ProcessInfo[]): ProcessInfo[] {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const parentOf = (p: ProcessInfo): ProcessInfo | undefined => {
    const parent = byPid.get(p.ppid);
    if (!parent || isReaper(parent)) return undefined;
    const known = p.startedAt !== undefined && parent.startedAt !== undefined;
    return known && !isChildOf(p, parent) ? undefined : parent;
  };
  const roots = new Map<number, ProcessInfo>();
  for (const p of list) {
    if (!runsInside(p, worktreesDir)) continue;
    let top = p;
    const seen = new Set<number>();
    for (;;) {
      seen.add(top.pid);
      const parent = parentOf(top);
      if (!parent) {
        roots.set(top.pid, top);
        break;
      }
      // Something else (the app, a terminal, Claude Code) still runs it.
      if (seen.has(parent.pid) || !(runsInside(parent, worktreesDir) || isLauncher(parent))) break;
      top = parent;
    }
  }
  return treeRoots([...roots.values()], list).filter((r) => sameProcess(r, r));
}

/**
 * Off Windows a start time is now minus ps's whole elapsed seconds, so two
 * scans of one process can differ by a second plus the time between them.
 */
const SCAN_START_SLACK_MS = 2_500;

/** Whether two start times are one process's, give or take `slackMs`. */
export function startsMatch(a: number, b: number, slackMs: number): boolean {
  return Math.abs(a - b) <= slackMs;
}

/** Windows' file names ignore case and take either slash. */
export function sameExecutable(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase()
    : a === b;
}

/**
 * The same process as before, not another that was given its pid: same
 * program, command line and start. With any of them unknown (a process the
 * app may not read, say) it can't tell, so it says no.
 */
export function sameProcess(before: ProcessInfo, now: ProcessInfo | undefined): boolean {
  return (
    now !== undefined &&
    now.pid === before.pid &&
    before.executable !== '' &&
    sameExecutable(now.executable, before.executable) &&
    before.commandLine !== '' &&
    now.commandLine === before.commandLine &&
    before.startedAt !== undefined &&
    now.startedAt !== undefined &&
    startsMatch(before.startedAt, now.startedAt, SCAN_START_SLACK_MS)
  );
}

export interface Leftovers {
  /** The top of each tree that was stopped. */
  stopped: ProcessInfo[];
  /** Ones still running after the kill. */
  failed: ProcessInfo[];
}

/**
 * Stops the processes in `before` that still run, except those still under
 * `keepUnder` (a session's own process, whose other children, such as its MCP
 * servers, carry on).
 */
export async function stopLeftovers(
  scanner: ProcessScanner,
  before: ProcessInfo[],
  opts: { keepUnder?: number; kill: KillTree },
): Promise<Leftovers> {
  if (before.length === 0) return { stopped: [], failed: [] };
  const now = await scanner.list();
  const byPid = new Map(now.map((p) => [p.pid, p]));
  const kept = new Set(
    opts.keepUnder !== undefined ? descendants(opts.keepUnder, now).map((p) => p.pid) : [],
  );
  const left = before.filter(
    (p) => p.pid !== opts.keepUnder && !kept.has(p.pid) && sameProcess(p, byPid.get(p.pid)),
  );
  return stopTrees(scanner, treeRoots(left, now), opts.kill);
}

/** Kills each tree, then checks which are really gone. */
export async function stopTrees(
  scanner: ProcessScanner,
  roots: ProcessInfo[],
  kill: KillTree,
): Promise<Leftovers> {
  // One that can't be told apart from a process given its pid later is left alone.
  const known = roots.filter((p) => sameProcess(p, p));
  if (known.length === 0) return { stopped: [], failed: [] };
  // Each kill can come seconds after the scan, by when the pid may be another process's.
  for (const p of known) await kill(p.pid, p);
  let after: Map<number, ProcessInfo>;
  try {
    after = new Map((await scanner.list()).map((p) => [p.pid, p]));
  } catch {
    // Nothing shows they've gone.
    return { stopped: [], failed: known };
  }
  const failed = known.filter((p) => sameProcess(p, after.get(p.pid)));
  return { stopped: known.filter((p) => !failed.includes(p)), failed };
}

/**
 * Shares one scan among callers that ask together (several sessions stopping
 * at quit, say). A caller that asks while a scan runs gets the next one, which
 * starts after it asked, so a kill it has just made shows.
 */
export function sharedScanner(scanner: ProcessScanner): ProcessScanner {
  let running: Promise<ProcessInfo[]> | null = null;
  let next: Promise<ProcessInfo[]> | null = null;
  const scan = (): Promise<ProcessInfo[]> => {
    const p = scanner.list().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };
  return {
    list() {
      if (!running) return scan();
      next ??= running
        .catch(() => undefined)
        .then(() => {
          next = null;
          return scan();
        });
      return next;
    },
    portOwners: (port) => scanner.portOwners(port),
    listening: () => scanner.listening(),
  };
}

/** Drops children whose ancestor is also in the list, so each tree is named and killed once. */
export function treeRoots(procs: ProcessInfo[], list: ProcessInfo[]): ProcessInfo[] {
  const pids = new Set(procs.map((p) => p.pid));
  const byPid = new Map(list.map((p) => [p.pid, p]));
  return procs.filter((p) => {
    const seen = new Set<number>();
    let child = p;
    let cur = byPid.get(p.ppid);
    while (cur && isChildOf(child, cur) && !seen.has(cur.pid)) {
      if (pids.has(cur.pid)) return false;
      seen.add(cur.pid);
      child = cur;
      cur = byPid.get(cur.ppid);
    }
    return true;
  });
}

/** A short name for a process, for messages: the program and its script. */
export function describeProcess(p: ProcessInfo): string {
  const cmd = p.commandLine.replace(/\s+/g, ' ').trim();
  const short = cmd.length > 200 ? `${cmd.slice(0, 200)}…` : cmd;
  return `PID ${p.pid}${short ? ` (${short})` : ''}`;
}

/**
 * What to say about processes stopped (or not): one line each, or null when
 * there were none. `ifFailed` follows each that won't stop: STOP_IT_YOURSELF
 * or MAY_STILL_HOLD.
 */
export function leftoversText(l: Leftovers, where: string, ifFailed: string): string | null {
  const lines = [
    ...l.stopped.map((p) => `Stopped ${describeProcess(p)}, left running ${where}.`),
    ...l.failed.map((p) => `Couldn't stop ${describeProcess(p)}, left running ${where}. ${ifFailed}`),
  ];
  return lines.length ? lines.join('\n') : null;
}
