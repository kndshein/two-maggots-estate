import { describe, expect, it, vi } from 'vitest';
import {
  descendants,
  leftoversText,
  byParentId,
  orphansUnder,
  parseMsysPs,
  parsePs,
  parseWindowsProcesses,
  parseListeners,
  repairGitBashParents,
  servingTasks,
  sameProcess,
  sharedScanner,
  startedWhileRunning,
  stopLeftovers,
  stopTrees,
  STOP_IT_YOURSELF,
  treeRoots,
  type ProcessInfo,
  type ProcessScanner,
} from '../../src/core/util/processes';
import { proc as p } from '../fakes/fake-processes';

const WT = 'C:\\data\\worktrees';
/** A process, its program the first word of its command line, as ps shows it. */

/** A machine whose processes the test changes; kill drops a pid and its tree. */
function machine(initial: ProcessInfo[]) {
  let list = [...initial];
  const scanner: ProcessScanner & { scans: number } = {
    scans: 0,
    list() {
      this.scans++;
      return Promise.resolve([...list]);
    },
    portOwners: () => Promise.resolve([]),
    listening: () => Promise.resolve([]),
  };
  const kill = vi.fn((pid: number) => {
    const gone = new Set([pid, ...descendants(pid, list).map((d) => d.pid)]);
    list = list.filter((x) => !gone.has(x.pid));
    return Promise.resolve();
  });
  return {
    scanner,
    kill,
    set: (l: ProcessInfo[]) => (list = l),
  };
}

describe('process lists', () => {
  it('reads Windows CIM output, one process or many, with or without a start time', () => {
    expect(parseWindowsProcesses('')).toEqual([]);
    expect(
      parseWindowsProcesses(
        JSON.stringify({ ProcessId: 5, ParentProcessId: 1, CommandLine: null, Started: null }),
      ),
    ).toEqual([{ pid: 5, ppid: 1, commandLine: '', executable: '' }]);
    const [one] = parseWindowsProcesses(
      JSON.stringify([
        {
          ProcessId: 7,
          ParentProcessId: 5,
          CommandLine: 'node x',
          ExecutablePath: 'C:\\nodejs\\node.exe',
          Started: '2026-12-01T10:00:00.0000000Z',
        },
      ]),
    );
    expect(one).toEqual({
      pid: 7,
      ppid: 5,
      commandLine: 'node x',
      executable: 'C:\\nodejs\\node.exe',
      startedAt: Date.parse('2026-12-01T10:00:00Z'),
    });
  });

  it('reads ps output, with days in the elapsed time, and skips lines it can’t read', () => {
    const now = 10_000_000;
    const list = parsePs(
      ['  12     1       05:03 node a.js', '13 12 1-02:00:01 /bin/sh -c x', 'garbage'].join('\n'),
      now,
    );
    expect(list).toEqual([
      { pid: 12, ppid: 1, startedAt: now - 303_000, commandLine: 'node a.js', executable: 'node' },
      {
        pid: 13,
        ppid: 12,
        startedAt: now - (86_400 + 7_201) * 1000,
        commandLine: '/bin/sh -c x',
        executable: '/bin/sh',
      },
    ]);
  });

  it('walks descendants at any depth, ignoring a process that names itself its parent', () => {
    const list = [p(1, 0, 'root'), p(2, 1, 'a'), p(3, 2, 'b'), p(4, 4, 'self'), p(5, 9, 'other')];
    expect(descendants(1, list).map((x) => x.pid)).toEqual([2, 3]);
    expect(descendants(4, list)).toEqual([]);
  });

  it('keeps only the top of each tree', () => {
    const list = [p(1, 0, 'a'), p(2, 1, 'b'), p(3, 2, 'c'), p(9, 0, 'd')];
    expect(treeRoots([list[1]!, list[2]!, list[3]!], list).map((x) => x.pid)).toEqual([2, 9]);
  });

  it('never takes a stranger for a child because Windows gave its ended parent’s pid to a later process', () => {
    // 20's parent ended; Windows gave its pid, 10, to the app's server, which started later.
    const server = p(10, 1, 'cmd.exe /c npm run dev', 5_000);
    const stranger = p(20, 10, 'C:\\Tools\\editor.exe', 2_000);
    const own = p(30, 10, 'node vite.js', 5_100);
    const list = [server, stranger, own, p(40, 20, 'helper.exe', 2_500)];
    expect(descendants(10, list).map((x) => x.pid)).toEqual([30]);
    expect(treeRoots([server, stranger], list).map((x) => x.pid)).toEqual([10, 20]);
  });

  it('can’t tell a child from a stranger with a start time unknown, nor walk from a pid not in the list', () => {
    const list = [p(10, 1, 'a'), { ...p(20, 10, 'b'), startedAt: undefined }];
    expect(descendants(10, list)).toEqual([]);
    expect(descendants(99, [p(5, 99, 'orphan')])).toEqual([]);
  });

  it('finds what an ended process started while it ran, though its pid now names another', () => {
    // Claude Code ran from 10 s to 20 s; pid 50 now names a program started at 30 s.
    const list = [
      p(50, 1, 'notepad.exe', 30_000),
      p(60, 50, 'node server.js', 15_000),
      p(61, 60, 'esbuild', 16_000),
      p(70, 50, 'notepad-helper.exe', 31_000),
      p(80, 50, 'too-early.exe', 5_000),
    ];
    expect(startedWhileRunning(50, 10_000, 20_000, list).map((x) => x.pid)).toEqual([60, 61]);
  });
});

describe('orphans under the worktrees', () => {
  const vite = (pid: number, ppid: number, started?: number) =>
    p(pid, ppid, `node ${WT}\\r1\\pip\\node_modules\\vite\\bin\\vite.js`, started);

  it('finds a server whose shell and npm are gone, from its topmost launcher', () => {
    const list = [
      p(100, 50, 'cmd.exe /d /s /c npm run dev'), // 50 is gone
      p(
        101,
        100,
        `"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\node_modules\\npm\\bin\\npm-cli.js run dev`,
      ),
      vite(102, 101),
    ];
    expect(orphansUnder(WT, list).map((x) => x.pid)).toEqual([100]);
  });

  it('leaves one the app, a terminal or a Claude Code session still runs', () => {
    const list = [
      p(10, 0, 'C:\\Estate\\Two Maggots Estate.exe'),
      p(11, 10, 'cmd.exe /c npm run dev'),
      vite(12, 11),
    ];
    expect(orphansUnder(WT, list)).toEqual([]);
  });

  it('counts a parent Windows gave a reused pid as gone', () => {
    const list = [p(10, 0, 'C:\\Estate\\Two Maggots Estate.exe', 5_000), vite(12, 10, 1_000)];
    expect(orphansUnder(WT, list).map((x) => x.pid)).toEqual([12]);
  });

  it('keeps a parent whose start it can’t tell as running the child, and doesn’t name a top it can’t identify', () => {
    const app = { ...p(10, 0, 'C:\\Estate\\Two Maggots Estate.exe'), startedAt: undefined };
    expect(orphansUnder(WT, [app, vite(12, 10)])).toEqual([]);
    expect(orphansUnder(WT, [{ ...vite(12, 3), startedAt: undefined }])).toEqual([]);
    expect(orphansUnder(WT, [{ ...vite(12, 3), executable: '' }])).toEqual([]);
  });

  it('ignores processes outside the worktrees, and a folder that only starts the same', () => {
    const list = [
      p(12, 3, 'node C:\\data\\worktrees-old\\x\\vite.js'),
      p(13, 3, 'node C:\\elsewhere\\vite.js'),
    ];
    expect(orphansUnder(WT, list)).toEqual([]);
  });

  it('counts a parent off Windows that is init, launchd or a systemd --user subreaper as gone', () => {
    const list = [
      p(1, 0, '/sbin/launchd'),
      p(40, 1, '/bin/sh -c npm run dev'),
      vite(41, 40),
      p(60, 1, '/usr/lib/systemd/systemd --user'),
      vite(61, 60),
    ];
    expect(orphansUnder(WT, list).map((x) => x.pid)).toEqual([40, 61]);
  });

  it('never climbs into an interactive shell, so a person’s terminal isn’t taken for a launcher', () => {
    const list = [
      p(20, 999, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), // its parent is gone
      p(21, 20, 'cmd.exe /d /s /c npm run dev'),
      vite(22, 21),
      p(30, 999, '/bin/bash -l'),
      p(31, 30, 'bash -lc "npm run dev"'),
      vite(32, 31),
    ];
    expect(orphansUnder(WT, list)).toEqual([]);
    // The same commands with their one-shot shells' parent gone are orphans, from the shell down.
    expect(orphansUnder(WT, list.slice(1, 3).concat(list.slice(4))).map((x) => x.pid)).toEqual([21, 31]);
  });

  it('takes a Unix shell running a script for a launcher, and reads only its own options', () => {
    const gone = (cmd: string) => [p(40, 999, cmd), vite(41, 40)];
    // A script, under options that take a value; then its own `-c config`, which isn't bash's.
    expect(
      orphansUnder(WT, gone('bash -o pipefail /c/tools/run-dev.sh -c dev.config')).map((x) => x.pid),
    ).toEqual([40]);
    expect(orphansUnder(WT, gone('bash --norc -ec "npm run dev"')).map((x) => x.pid)).toEqual([40]);
    // Interactive: options only, or commands read from its input.
    for (const cmd of [
      'bash --login -i',
      'bash -O extglob',
      'bash -eo pipefail -i',
      'bash --rcfile "C:/Users/Ada Fern/.bashrc" -i',
      'bash -s -- -c x',
      'bash - script.sh',
      '/usr/bin/bash',
    ])
      expect(orphansUnder(WT, gone(cmd))).toEqual([]);
  });

  it('climbs through npm off Windows, where ps shows the title npm gives itself', () => {
    const list = [
      p(1, 0, '/sbin/launchd'),
      p(50, 1, 'npm run dev'), // the agent's shell that ran it is gone
      p(51, 50, 'sh -c vite'),
      p(52, 51, '/data/worktrees/r1/pip/node_modules/.bin/vite'),
    ];
    expect(orphansUnder('/data/worktrees', list).map((x) => x.pid)).toEqual([50]);
  });

  it('leaves a terminal kept open after its command, and a program opened on a worktree’s folder', () => {
    const list = [
      p(70, 999, 'pwsh.exe -NoExit -Command . shell-integration.ps1'),
      p(71, 70, 'cmd.exe /d /s /c npm run dev'),
      vite(72, 71),
      // An editor whose launcher has exited, opened on Pip's worktree.
      p(80, 999, `"C:\\Program Files\\Editor\\editor.exe" ${WT}\\r1\\pip`),
    ];
    expect(orphansUnder(WT, list)).toEqual([]);
  });

  it('leaves an editor opened on a file in a worktree, with the person’s terminals under it', () => {
    const list = [
      p(1, 0, '/sbin/launchd'),
      p(80, 1, `/Applications/Editor.app/Contents/MacOS/Editor /data/worktrees/r1/pip/src/app.ts`),
      p(81, 80, '/bin/zsh -il'),
      p(90, 999, `"C:\\Program Files\\Editor\\editor.exe" ${WT}\\r1\\pip\\src\\app.ts`),
    ];
    expect(orphansUnder('/data/worktrees', list)).toEqual([]);
    expect(orphansUnder(WT, list)).toEqual([]);
  });

  it('finds a program that lives in a worktree, or a runtime given a script there', () => {
    const list = [
      p(1, 0, '/sbin/launchd'),
      p(40, 1, '/data/worktrees/r1/pip/node_modules/@esbuild/linux-x64/bin/esbuild --service'),
      p(41, 1, 'python3 /data/worktrees/r1/pip/manage.py runserver'),
      p(42, 1, '/usr/bin/node --inspect /data/worktrees/r1/pip/server.js'),
    ];
    expect(orphansUnder('/data/worktrees', list).map((x) => x.pid)).toEqual([40, 41, 42]);
  });

  it('matches paths whatever their slashes and case', () => {
    const list = [p(12, 3, 'node c:/DATA/worktrees/R1/pip/vite.js')];
    expect(orphansUnder(WT, list).map((x) => x.pid)).toEqual([12]);
  });
});

describe('stopping what was left', () => {
  it('knows a pid given to another program is not the same process', () => {
    const before = p(5, 1, 'node a.js', 100);
    expect(sameProcess(before, p(5, 1, 'node a.js', 100))).toBe(true);
    expect(sameProcess(before, p(5, 1, 'notepad.exe', 100))).toBe(false);
    expect(sameProcess(before, p(5, 1, 'node a.js', 10_000))).toBe(false);
    expect(sameProcess(before, undefined)).toBe(false);
  });

  it('knows a pid reused within the same moment is another process when its program differs', () => {
    const before = p(5, 1, 'node a.js', 100);
    expect(sameProcess(before, { ...before, executable: 'C:\\Elsewhere\\node.exe' })).toBe(false);
  });

  it('says no when it can’t tell: a start time, program or command line unknown', () => {
    const before = p(5, 1, 'node a.js', 100);
    expect(sameProcess({ ...before, startedAt: undefined }, before)).toBe(false);
    expect(sameProcess(before, { ...before, startedAt: undefined })).toBe(false);
    expect(sameProcess({ ...before, executable: '' }, { ...before, executable: '' })).toBe(false);
    expect(sameProcess({ ...before, commandLine: '' }, { ...before, commandLine: '' })).toBe(false);
  });

  it('leaves alone a tree it couldn’t know again, and counts all as still running when it can’t look', async () => {
    const unknown = { ...p(3, 1, 'node vite.js'), startedAt: undefined };
    const m = machine([unknown]);
    expect(await stopTrees(m.scanner, [unknown], m.kill)).toEqual({ stopped: [], failed: [] });
    expect(m.kill).not.toHaveBeenCalled();
    const server = p(4, 1, 'node vite.js');
    const blind: ProcessScanner = { ...m.scanner, list: () => Promise.reject(new Error('no scan')) };
    expect(await stopTrees(blind, [server], m.kill)).toEqual({ stopped: [], failed: [server] });
  });

  it('knows one process across two ps scans, though its start time is worked out from whole seconds', () => {
    // 05:03 elapsed at the first scan; 1.9 s later ps says 05:04.
    const [first] = parsePs('12 1 05:03 node a.js', 10_000_000);
    const [second] = parsePs('12 1 05:04 node a.js', 10_001_900);
    expect(sameProcess(first!, second)).toBe(true);
  });

  it('stops the trees still running, but not what lives on under the session, nor a reused pid', async () => {
    const cli = p(1, 0, 'claude');
    const mcp = p(2, 1, 'node mcp.js');
    const server = p(3, 9, 'node vite.js');
    const child = p(4, 3, 'esbuild');
    const reused = p(6, 0, 'node old.js', 1);
    const m = machine([cli, mcp, server, child, { ...reused, commandLine: 'notepad.exe' }]);
    const res = await stopLeftovers(m.scanner, [cli, mcp, server, child, reused], {
      keepUnder: 1,
      kill: m.kill,
    });
    expect(m.kill.mock.calls.map((c) => c[0])).toEqual([3]);
    expect(res).toEqual({ stopped: [server], failed: [] });
  });

  it('says which wouldn’t stop', async () => {
    const stuck = p(3, 9, 'node vite.js');
    const m = machine([stuck]);
    const res = await stopLeftovers(m.scanner, [stuck], { kill: () => Promise.resolve() });
    expect(res).toEqual({ stopped: [], failed: [stuck] });
    expect(leftoversText(res, 'after its session ended', STOP_IT_YOURSELF)).toBe(
      `Couldn't stop PID 3 (node vite.js), left running after its session ended. ${STOP_IT_YOURSELF}`,
    );
    expect(leftoversText({ stopped: [], failed: [] }, 'x', STOP_IT_YOURSELF)).toBeNull();
  });

  it('doesn’t scan when there was nothing to begin with', async () => {
    const m = machine([]);
    expect(await stopLeftovers(m.scanner, [], { kill: m.kill })).toEqual({ stopped: [], failed: [] });
    expect(m.scanner.scans).toBe(0);
  });
});

describe('a shared scanner', () => {
  it('gives callers who ask during a scan the next one, so a kill they just made shows', async () => {
    const results: Array<(l: ProcessInfo[]) => void> = [];
    const base: ProcessScanner = {
      list: () => new Promise((r) => results.push(r)),
      portOwners: () => Promise.resolve([]),
      listening: () => Promise.resolve([]),
    };
    const shared = sharedScanner(base);
    const first = shared.list();
    const second = shared.list();
    const third = shared.list();
    expect(results).toHaveLength(1);
    results[0]!([p(1, 0, 'before the kill')]);
    expect((await first)[0]!.commandLine).toBe('before the kill');
    await vi.waitFor(() => expect(results).toHaveLength(2));
    results[1]!([p(1, 0, 'after')]);
    expect(await second).toEqual(await third);
    expect((await second)[0]!.commandLine).toBe('after');
    // Once idle, a call scans at once.
    void shared.list();
    expect(results).toHaveLength(3);
  });

  it('still scans for later callers after one fails', async () => {
    let n = 0;
    const base: ProcessScanner = {
      list: () => (n++ === 0 ? Promise.reject(new Error('boom')) : Promise.resolve([p(1, 0, 'ok')])),
      portOwners: () => Promise.resolve([]),
      listening: () => Promise.resolve([]),
    };
    const shared = sharedScanner(base);
    const first = shared.list();
    const second = shared.list();
    await expect(first).rejects.toThrow('boom');
    expect(await second).toHaveLength(1);
  });
});

describe('Git Bash’s parents', () => {
  const NPX = `"C:\\Program Files\\Git\\usr\\bin\\bash.exe" /c/nodejs/npx playwright test -c ${WT}\\r1\\pip\\pw.config.mjs`;
  /**
   * An agent's test run as Windows shows it: Git Bash ran the npx script in a
   * process it left (25), so the bash running it names a parent that's gone.
   */
  const run = [
    p(10, 1, 'node C:\\claude\\cli.js'),
    p(
      20,
      10,
      `"C:\\Program Files\\Git\\usr\\bin\\bash.exe" -c "npx playwright test -c pw.config.mjs > run.log; echo done"`,
    ),
    p(30, 25, NPX),
    p(31, 30, 'node C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js playwright test'),
    p(32, 31, 'cmd.exe /d /s /c playwright test'),
    p(33, 32, `node ${WT}\\r1\\pip\\node_modules\\@playwright\\test\\cli.js test`),
  ];
  /** Git Bash's own records of the two bashes: 300 was started by 200. */
  const msys = (shellAlive: boolean) => [
    [
      ...(shellAlive ? [{ pid: 200, ppid: 1, winpid: 20 }] : []),
      { pid: 300, ppid: shellAlive ? 200 : 1, winpid: 30 },
    ],
  ];

  it('reads Git Bash’s ps, with or without a status letter', () => {
    const out = [
      '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      '      300     200     200         30  ?         197609 22:42:13 /usr/bin/bash',
      'S     301     300     200         31  pty0      197609   Dec 13 /usr/bin/sleep',
      '',
    ].join('\r\n');
    expect(parseMsysPs(out)).toEqual([
      { pid: 300, ppid: 200, winpid: 30 },
      { pid: 301, ppid: 300, winpid: 31 },
    ]);
  });

  it('gives a process whose parent looks gone the parent Git Bash knows, keeping Windows’ for taskkill', () => {
    const fixed = repairGitBashParents(run, msys(true));
    expect(fixed.find((x) => x.pid === 30)).toMatchObject({ ppid: 20, winPpid: 25 });
    expect(fixed.filter((x) => x.pid !== 30)).toEqual(run.filter((x) => x.pid !== 30));
    expect(descendants(10, fixed).map((x) => x.pid)).toEqual([20, 30, 31, 32, 33]);
    expect(byParentId(20, fixed)).toEqual([]);
  });

  it('leaves a test run alone while the command that started it still runs, and stops it once that has gone', () => {
    expect(orphansUnder(WT, repairGitBashParents(run, msys(true)))).toEqual([]);
    const shellGone = repairGitBashParents(
      run.filter((x) => x.pid !== 20),
      msys(false),
    );
    expect(orphansUnder(WT, shellGone).map((x) => x.pid)).toEqual([30]);
  });

  it('keeps Windows’ parent where it still runs the process, or Git Bash’s parent isn’t in the scan or started later', () => {
    const alive = run.map((x) => (x.pid === 30 ? { ...x, ppid: 20 } : x));
    expect(repairGitBashParents(alive, [[{ pid: 300, ppid: 999, winpid: 30 }]])).toEqual(alive);
    expect(repairGitBashParents(run, [[{ pid: 300, ppid: 200, winpid: 30 }]])).toEqual(run);
    const later = run.map((x) => (x.pid === 20 ? { ...x, startedAt: 5_000 } : x));
    expect(repairGitBashParents(later, msys(true))).toEqual(later);
  });

  it('looks up a parent only in the install that started the process, since each numbers its own', () => {
    const other = p(40, 1, '"C:\\msys64\\usr\\bin\\bash.exe" -c "make watch"', 900);
    // Another install's 200 is the person's shell, 40; this install has no 200.
    const installs = [[{ pid: 300, ppid: 200, winpid: 30 }], [{ pid: 200, ppid: 1, winpid: 40 }]];
    const list = [...run, other];
    expect(repairGitBashParents(list, installs)).toEqual(list);
  });

  it('finds a server Git Bash started, under the shell that runs its command', () => {
    const tasks = [{ id: 'serve', command: 'npm run serve' }];
    const served = [
      p(10, 1, 'node C:\\claude\\cli.js'),
      p(20, 10, `"C:\\Program Files\\Git\\usr\\bin\\bash.exe" -c "npm run serve; echo done"`),
      p(30, 25, '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" /c/nodejs/npm run serve'),
      p(31, 30, 'node serve.js'),
    ];
    const on = [{ pid: 31, since: 2_000 }];
    expect(servingTasks(tasks, 10, served, on)).toEqual(new Map());
    expect(servingTasks(tasks, 10, repairGitBashParents(served, msys(true)), on)).toEqual(
      new Map([['serve', 2_000]]),
    );
  });
});

describe('servingTasks', () => {
  const CLI = 100;
  const list = [
    p(CLI, 1, 'claude.exe'),
    // Claude's shell around each command, quoted its own way.
    p(200, CLI, `bash -c -l "eval 'npm run dev' < /dev/null"`),
    p(201, 200, 'node vite.js'),
    p(300, CLI, `bash -c -l "eval 'npm run build' < /dev/null"`),
    p(400, CLI, `bash -c -l "eval 'npx vitest --ui' < /dev/null"`),
    // The same command run by someone else: not this session's.
    p(500, 1, `bash -c "npm run dev"`),
    p(600, CLI, 'bash -c "ls"'),
  ];
  /** These pids listen, since 1,000. */
  const on = (...pids: number[]) => pids.map((pid) => ({ pid, since: 1_000 }));
  const tasks = [
    { id: 'dev', command: 'npm run dev' },
    { id: 'build', command: 'npm run build' },
    { id: 'tests', command: 'npx vitest --ui' },
    { id: 'short', command: 'ls' },
    { id: 'agent' },
  ];

  it('finds the commands listening on a port, at any depth under the shell that runs them', () => {
    expect(servingTasks(tasks, CLI, list, on(201))).toEqual(new Map([['dev', 1_000]]));
    expect(servingTasks(tasks, CLI, list, on(200))).toEqual(new Map([['dev', 1_000]]));
  });

  it('never counts a test runner, a command too short to match, or one outside the session', () => {
    expect(servingTasks(tasks, CLI, list, on(400, 600, 500))).toEqual(new Map());
  });

  it('gives each process to the longest command it shows, so a similar command isn’t taken for it', () => {
    const both = [
      p(CLI, 1, 'claude.exe'),
      p(200, CLI, `bash -c -l "eval 'npm run dev' < /dev/null"`),
      p(300, CLI, `bash -c -l "eval 'npm run dev:api' < /dev/null"`),
    ];
    const cmds = [
      { id: 'dev', command: 'npm run dev' },
      { id: 'api', command: 'npm run dev:api' },
    ];
    expect(servingTasks(cmds, CLI, both, on(300))).toEqual(new Map([['api', 1_000]]));
    expect(servingTasks(cmds, CLI, both, on(200))).toEqual(new Map([['dev', 1_000]]));
  });

  it('says the earliest each can have started listening: when its process started, if the machine can’t tell', () => {
    const started = list.map((x) => (x.pid === 201 ? { ...x, startedAt: 5_000 } : x));
    const two = [
      { pid: 200, since: 9_000 },
      { pid: 201, since: 7_000 },
    ];
    expect(servingTasks(tasks, CLI, started, two)).toEqual(new Map([['dev', 7_000]]));
    expect(servingTasks(tasks, CLI, started, [{ pid: 201 }])).toEqual(new Map([['dev', 5_000]]));
    expect(servingTasks(tasks, CLI, list, [{ pid: 400 }, { pid: 300 }])).toEqual(new Map([['build', 1_300]]));
  });

  it('reads who listens, and since when where the machine tells', () => {
    expect(parseListeners('4012 2026-12-13T10:00:05.0000000Z\r\n4012\r\n\r\nnonsense\r\n')).toEqual([
      { pid: 4012, since: Date.UTC(2026, 11, 13, 10, 0, 5) },
      { pid: 4012 },
    ]);
  });

  it('finds none when nothing listens', () => {
    expect(servingTasks(tasks, CLI, list, on())).toEqual(new Map());
  });
});
