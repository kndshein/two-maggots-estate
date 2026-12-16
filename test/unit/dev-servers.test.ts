import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cutLine,
  DevServerService,
  hideSecrets,
  type DevServerDeps,
  type SpawnServer,
} from '../../src/core/dev/dev-servers';
import type { DevServerRow } from '../../src/core/db';
import { descendants, MAY_STILL_HOLD, type ProcessInfo } from '../../src/core/util/processes';

const CMD = 'C:\\WINDOWS\\system32\\cmd.exe';
import type { Agent, Room, RoomDevConfig } from '../../src/shared/models';
import { proc } from '../fakes/fake-processes';

/** A fake machine: spawned servers, who listens on which port, and other processes. */
class Machine {
  nextPid = 1000;
  /** port → pid listening */
  listening = new Map<number, number>();
  /** Ports something the app can't see answers on. */
  hidden = new Set<number>();
  others: ProcessInfo[] = [];
  children = new Map<number, EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter }>();
  spawned: Array<{ command: string; cwd: string; env: Record<string, string>; pid: number }> = [];
  /** Whether a spawned server starts listening by itself. */
  autoListen = true;
  /** Pids that won't die. */
  stubborn = new Set<number>();

  spawn = (command: string, opts: { cwd: string; env: Record<string, string> }) => {
    const pid = this.nextPid++;
    // As Node's spawn with a shell on Windows.
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      spawnfile: CMD,
      spawnargs: [CMD, '/d', '/s', '/c', `"${command}"`],
    });
    this.children.set(pid, child);
    this.spawned.push({ command, cwd: opts.cwd, env: opts.env, pid });
    const port = Number(opts.env.PORT);
    if (this.autoListen && opts.env.PORT)
      queueMicrotask(() => this.children.has(pid) && this.listening.set(port, pid));
    return child;
  };

  probe = (port: number) => Promise.resolve(this.listening.has(port) || this.hidden.has(port));

  kill = vi.fn((pid: number) => {
    if (this.stubborn.has(pid)) return Promise.resolve();
    const gone = new Set([pid, ...descendants(pid, this.others).map((p) => p.pid)]);
    this.others = this.others.filter((p) => !gone.has(p.pid));
    for (const [port, owner] of this.listening) if (gone.has(owner)) this.listening.delete(port);
    const child = this.children.get(pid);
    if (child) {
      this.children.delete(pid);
      child.emit('exit', null);
    }
    return Promise.resolve();
  });

  /** The server exits by itself. */
  crash(pid: number, code = 1) {
    for (const [port, owner] of this.listening) if (owner === pid) this.listening.delete(port);
    const child = this.children.get(pid)!;
    this.children.delete(pid);
    child.emit('exit', code);
  }

  scanner = {
    list: () => Promise.resolve([...this.others]),
    portOwners: (port: number) =>
      Promise.resolve(
        this.others.some((p) => p.pid === this.listening.get(port)) ? [this.listening.get(port)!] : [],
      ),
    listening: () => Promise.resolve([...this.listening.values()].map((pid) => ({ pid }))),
  };
}

describe('DevServerService', () => {
  let dir: string;
  let m: Machine;
  let rooms: Room[];
  let agents: Agent[];
  let rows: Map<string, DevServerRow>;
  let reports: Array<[string | null, string]>;
  let svc: DevServerService;

  const worktrees = () => join(dir, 'worktrees');
  const makeWorktree = (name: string, pkg: object = { scripts: { dev: 'vite' } }, modules = true) => {
    const wt = join(worktrees(), 'r1', name);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, 'package.json'), JSON.stringify(pkg));
    if (modules) mkdirSync(join(wt, 'node_modules'));
    return wt;
  };
  const room = (id: string, dev: Partial<RoomDevConfig> = {}): Room =>
    ({
      id,
      name: id === 'r1' ? 'Garden' : 'Shed',
      kind: 'repo',
      path: join(dir, id),
      repos: [],
      issueLimit: null,
      linear: null,
      createdAt: 0,
      dev: { command: null, node: null, port: null, ...dev },
    }) as Room;
  const agent = (id: string, name: string, roomId = 'r1', wt: string | null = makeWorktree(id)): Agent =>
    ({
      id,
      name,
      roomId,
      role: 'worker',
      worktreePath: wt,
      repoWorktrees: [] as Agent['repoWorktrees'],
    }) as Agent;

  const build = (over: Partial<DevServerDeps> = {}) =>
    new DevServerService({
      agents: {
        get: (id) => agents.find((a) => a.id === id),
        list: () => agents,
        roomOf: (a) => rooms.find((r) => r.id === a.roomId),
      },
      rooms: {
        list: () => rooms,
        get: (id) => rooms.find((r) => r.id === id),
        setDevPort: (id, port) => {
          rooms = rooms.map((r) => (r.id === id ? { ...r, dev: { ...r.dev, port } } : r));
        },
      },
      repo: {
        list: () => [...rows.values()],
        put: (r) => void rows.set(`${r.agentId}:${r.name}`, r),
        remove: (id, name, pid) => {
          if (pid === undefined || rows.get(`${id}:${name}`)?.pid === pid) rows.delete(`${id}:${name}`);
        },
        clear: () => rows.clear(),
      },
      scanner: m.scanner,
      node: { installs: () => Promise.resolve({ system: { version: '22.12.0', dir: null }, installed: [] }) },
      worktreesDir: worktrees(),
      report: (id, text) => void reports.push([id, text]),
      changed: () => undefined,
      // Only what the service uses of a child process.
      spawn: m.spawn as unknown as SpawnServer,
      probe: m.probe,
      kill: m.kill,
      readyTimeoutMs: 200,
      probeEveryMs: 5,
      settleMs: 5,
      ...over,
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-dev-'));
    m = new Machine();
    rooms = [room('r1'), room('r2', { port: 5174 })];
    agents = [agent('a', 'Pip'), agent('b', 'Moss')];
    rows = new Map();
    reports = [];
    svc = build();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gives a room the framework’s usual port on first use, keeps it, and runs from the agent’s worktree', async () => {
    const info = await svc.start('a', 'switch');
    expect(info).toMatchObject({
      port: 5173,
      status: 'running',
      url: 'http://localhost:5173/',
      node: '22.12.0',
    });
    expect(rooms[0]!.dev.port).toBe(5173);
    expect(m.spawned[0]).toMatchObject({
      command: 'npm run dev -- --port 5173 --strictPort',
      cwd: agents[0]!.worktreePath,
    });
    expect(m.spawned[0]!.env.PORT).toBe('5173');
    expect(rows.get('a:dev')).toMatchObject({
      name: 'dev',
      port: 5173,
      pid: m.spawned[0]!.pid,
      executable: CMD,
      commandLine: `${CMD} /d /s /c "npm run dev -- --port 5173 --strictPort"`,
    });
  });

  it('keeps the server as a scan shows it once it answers, where the shell has replaced itself', async () => {
    // Off Windows sh runs the command in its own pid, so a scan shows npm, not `/bin/sh -c …`.
    const npm = { ...proc(m.nextPid, 1, 'npm run dev -- --port 5173 --strictPort'), executable: 'npm' };
    m.others = [npm];
    await svc.start('a', 'switch');
    await vi.waitFor(() =>
      expect(rows.get('a:dev')).toMatchObject({
        pid: npm.pid,
        executable: 'npm',
        commandLine: npm.commandLine,
      }),
    );
  });

  it('skips a port another room has when giving one out', async () => {
    rooms = [room('r1'), room('r2', { port: 5173 })];
    expect((await svc.start('a', 'switch')).port).toBe(5174);
  });

  it('gives a new room a port no running server is on, and names a server of the app’s that holds a room’s port', async () => {
    await svc.start('a', 'switch'); // 5173, Garden's
    const moss = await svc.start('b', 'self'); // 5174 is Shed's saved port
    expect(moss.port).toBe(5175);
    rooms.push(room('r3'));
    agents.push(agent('c', 'Wren', 'r3'));
    expect((await svc.start('c', 'switch')).port).toBe(5176);
    expect(rooms[2]!.dev.port).toBe(5176);

    // Shed is given Moss's side-by-side port in Settings.
    rooms[1] = room('r2', { port: 5175 });
    agents.push(agent('d', 'Fern', 'r2'));
    const mossPid = m.spawned[1]!.pid;
    m.others.push(proc(mossPid, 1, 'cmd /c npm run dev'));
    await expect(svc.start('d', 'switch')).rejects.toThrow(
      "Port 5175 is in use by Moss's dev server in Garden. Stop it, or give the room another port in Settings.",
    );
    expect(m.kill).not.toHaveBeenCalledWith(mossPid);
  });

  it('a stop waits for the server to exit, so switching finds the port free', async () => {
    // As off Windows: the kill only sends the signal, and the process goes a little later.
    const kill = vi.fn((pid: number) => {
      setTimeout(() => void m.kill(pid), 30);
      return Promise.resolve();
    });
    svc = build({ kill });
    await svc.start('a', 'switch');
    expect((await svc.start('b', 'switch')).port).toBe(5173);
    expect(m.children.has(m.spawned[0]!.pid)).toBe(false);
  });

  it('uses the room’s port as saved when the start gets its turn, not when it was asked for', async () => {
    rooms = [room('r1', { port: 5173 })];
    const first = svc.start('a', 'switch');
    const second = svc.start('b', 'switch');
    rooms = [room('r1', { port: 5180 })];
    // The first took its turn after the change too, then gave the port to the second.
    const firstFailed = expect(first).rejects.toThrow('It was stopped before it was ready.');
    expect((await second).port).toBe(5180);
    await firstFailed;
    expect(m.spawned.map((x) => x.env.PORT)).toEqual(['5180', '5180']);
  });

  it('switching replaces the server on the room’s port and reuses the port', async () => {
    await svc.start('a', 'switch');
    const info = await svc.start('b', 'switch');
    expect(info.port).toBe(5173);
    expect(m.kill).toHaveBeenCalledWith(m.spawned[0]!.pid);
    expect(svc.list().map((s) => s.agentName)).toEqual(['Moss']);
    expect([...rows.keys()]).toEqual(['b:dev']);
  });

  it('a worker’s own server goes beside another agent’s, on the next free port, and is reused', async () => {
    await svc.start('a', 'switch');
    m.hidden.add(5174);
    const mine = await svc.start('b', 'self');
    expect(mine.port).toBe(5175);
    expect(svc.list()).toHaveLength(2);
    expect(m.kill).not.toHaveBeenCalled();
    expect((await svc.start('b', 'self')).port).toBe(5175);
    expect(m.spawned).toHaveLength(2);
    // Switching it moves it onto the room's port, replacing Pip's.
    expect((await svc.start('b', 'switch')).port).toBe(5173);
    expect(svc.list().map((s) => [s.agentName, s.port])).toEqual([['Moss', 5173]]);
  });

  it('stops a server left running from an agent worktree that holds the port, and says so', async () => {
    rooms = [room('r1', { port: 5173 })];
    m.others = [proc(77, 3, `node ${agents[1]!.worktreePath}\\node_modules\\vite\\bin\\vite.js`)];
    m.listening.set(5173, 77);
    const info = await svc.start('a', 'switch');
    expect(info.port).toBe(5173);
    expect(m.kill).toHaveBeenCalledWith(77, expect.objectContaining({ pid: 77 }));
    expect(reports).toEqual([
      [
        'b',
        expect.stringMatching(/^Stopped PID 77 .*left running from Moss's worktree, which held port 5173\.$/),
      ],
    ]);
  });

  /** Whether a message asks the person to stop or free something. */
  const asksToStop = (text: string) => /Stop it|Free it|Task Manager|Activity Monitor|with kill/.test(text);

  it('fails, naming it, when an unrelated program holds the port, stops nothing and asks nobody to', async () => {
    rooms = [room('r1', { port: 4321 })];
    m.others = [proc(9152, 1, 'node C:\\elsewhere\\astro.js dev')];
    m.listening.set(4321, 9152);
    const err = await svc.start('a', 'switch').catch((e: Error) => e);
    expect((err as Error).message).toBe(
      "Port 4321 is in use by PID 9152 (node C:\\elsewhere\\astro.js dev), which the app didn't start, so it was left alone. Give the room another port in Settings: 4322 is free.",
    );
    expect(asksToStop((err as Error).message)).toBe(false);
    expect(m.kill).not.toHaveBeenCalled();
    expect(m.spawned).toHaveLength(0);
  });

  it('leaves a program run from an agent’s worktree that something still runs, saying whose worktree', async () => {
    rooms = [room('r1', { port: 5173 }), room('r2', { port: 5174 })];
    // Its parent, a Claude Code session, still runs.
    m.others = [proc(3, 1, 'C:\\Tools\\claude.exe'), proc(77, 3, `node ${agents[1]!.worktreePath}\\vite.js`)];
    m.listening.set(5173, 77);
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      new RegExp(
        "^Port 5173 is in use by PID 77 \\(.*\\), running from Moss's worktree but not as one of the app's dev servers, so it was left alone\\. Give the room another port in Settings: 5175 is free\\.$",
      ),
    );
    expect(m.kill).not.toHaveBeenCalled();
  });

  it('fails when something it can’t see answers on the port, naming a free port only if there is one', async () => {
    rooms = [room('r1', { port: 5173 }), room('r2', { port: 5174 })];
    m.hidden.add(5173);
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      "Port 5173 is in use by a program the app can't see. Give the room another port in Settings: 5175 is free.",
    );
    for (let port = 5175; port <= 5223; port++) m.hidden.add(port);
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      /^Port 5173 is in use by a program the app can't see\. Give the room another port in Settings\.$/,
    );
  });

  it('says when a left-behind server on the port won’t stop, without asking anyone to stop it', async () => {
    rooms = [room('r1', { port: 5173 })];
    m.others = [proc(77, 3, `node ${agents[1]!.worktreePath}\\vite.js`)];
    m.listening.set(5173, 77);
    m.stubborn.add(77);
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      /held by .* and it wouldn't stop\. Give the room another port in Settings: 5174 is free\.$/,
    );
    expect(reports[0]![1]).toMatch(/^Couldn't stop /);
    expect(reports[0]![1].endsWith(MAY_STILL_HOLD)).toBe(true);
    expect(asksToStop(reports[0]![1])).toBe(false);
  });

  it('refuses rooms that get no server, saying why', async () => {
    agents = [agent('d', 'Fern', 'r1', makeWorktree('d', { scripts: { dev: 'vite' } }, false))];
    await expect(svc.start('d', 'switch')).rejects.toThrow(/no node_modules yet/);
    agents = [agent('e', 'Bee', 'r1', makeWorktree('e', { scripts: { build: 'x' } }))];
    await expect(svc.start('e', 'switch')).rejects.toThrow(/no "dev" script/);
  });

  it('reports a server that exits before it answers as its start’s error, with its output', async () => {
    m.autoListen = false;
    const start = svc.start('a', 'switch');
    await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
    m.children.get(m.spawned[0]!.pid)!.stderr.emit('data', '\u001b[31mError: Cannot find module\u001b[0m\n');
    m.crash(m.spawned[0]!.pid);
    await expect(start).rejects.toThrow(
      /exited before it answered on port 5173\. Its last output:\nError: Cannot find module$/,
    );
    expect(svc.list()[0]).toMatchObject({ status: 'crashed', error: 'It exited with code 1.' });
    expect(reports).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('stops a server that never answers on its port, saying so', async () => {
    m.autoListen = false;
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      /Nothing answered on port 5173 after 0 s, so it was stopped/,
    );
    expect(m.kill).toHaveBeenCalledWith(m.spawned[0]!.pid);
    expect(svc.list()).toEqual([]);
  });

  it('tells the agent and the majordomo when a running server crashes', async () => {
    await svc.start('a', 'switch');
    m.crash(m.spawned[0]!.pid, 3);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports).toEqual([
      ['a', expect.stringMatching(/^Its dev server on port 5173 stopped\. It exited with code 3\./)],
    ]);
    expect(svc.list().map((s) => s.status)).toEqual(['crashed']);
    expect(svc.urlOf('a')).toBeNull();
  });

  it('a stop during the start ends it without calling it a crash', async () => {
    m.autoListen = false;
    const start = svc.start('a', 'switch');
    await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
    await svc.stop('a');
    await expect(start).rejects.toThrow(/stopped before it was ready/);
    expect(reports).toEqual([]);
    expect(svc.list()).toEqual([]);
  });

  it('stops the server around a branch switch and starts it again on the same terms, even if the switch fails', async () => {
    await svc.start('a', 'switch');
    m.hidden.add(5174);
    await svc.start('b', 'self');
    await expect(
      svc.around('b', async () => {
        expect(svc.get('b')).toBeNull();
        throw new Error('checkout failed');
      }),
    ).rejects.toThrow('checkout failed');
    expect(svc.get('b')?.port).toBe(5175);
    expect(svc.get('a')?.port).toBe(5173);
    // With no server, it just runs.
    expect(await svc.around('nobody', () => Promise.resolve(7))).toBe(7);
  });

  it('a branch switch waits for the port, not for the server to answer, and says later if it never did', async () => {
    await svc.start('a', 'switch');
    m.autoListen = false;
    await svc.around('a', () => Promise.resolve());
    expect(svc.get('a')?.status).toBe('starting');
    expect(reports).toEqual([]);
    await vi.waitFor(() =>
      expect(reports).toEqual([
        [
          'a',
          expect.stringMatching(/didn't start again after the branch switch: Nothing answered on port 5173/),
        ],
      ]),
    );
  });

  it('says when the server doesn’t come back after a branch switch', async () => {
    await svc.start('a', 'switch');
    await svc.around('a', () => {
      rmSync(join(agents[0]!.worktreePath!, 'package.json'));
      return Promise.resolve();
    });
    expect(reports).toEqual([
      ['a', expect.stringMatching(/didn't start again after the branch switch: .*no package\.json/)],
    ]);
  });

  it('stops every server in a room, and refuses new ones once closing', async () => {
    await svc.start('a', 'switch');
    m.hidden.add(5174);
    await svc.start('b', 'self');
    await svc.stopRoom('r1');
    expect(svc.list()).toEqual([]);
    svc.stopAll();
    await expect(svc.start('a', 'switch')).rejects.toThrow(/closing/);
  });

  it('after a crash, stops only the servers its rows name that still run as the same process', async () => {
    const at = Date.now() - 60_000;
    const wt = agents[0]!.worktreePath!;
    const command = `${CMD} /d /s /c "npm run dev -- --port 5173"`;
    const row = (agentId: string, pid: number, over: Partial<DevServerRow> = {}): DevServerRow => ({
      agentId,
      name: 'dev',
      roomId: 'r1',
      pid,
      port: 5173,
      cwd: wt,
      startedAt: at,
      executable: CMD,
      commandLine: command,
      ...over,
    });
    /** The server's shell, started just after the row, and its node, run from `folder` (or naming none). */
    const tree = (pid: number, folder: string | null, exe = CMD) => [
      { ...proc(pid, 1, command, at + 200), executable: exe },
      proc(
        pid + 100,
        pid,
        folder ? `node ${folder}\\node_modules\\vite\\bin\\vite.js` : 'node  server.js',
        at + 300,
      ),
    ];
    agents.push(agent('f', 'Fern'));
    rows.set('a:dev', row('a', 50));
    // Its pid went to another program since.
    rows.set('b:dev', row('b', 51));
    // The same command started at the same moment, but from another agent's worktree.
    rows.set('c:dev', row('c', 53));
    // The same command, moment and folder, but another program.
    rows.set('d:dev', row('d', 54));
    // From before the app kept what it started: it can't tell, so only forgets it.
    rows.set('e:dev', row('e', 55, { executable: null, commandLine: null }));
    // A script that names no folder: nothing says it runs elsewhere.
    rows.set('f:dev', row('f', 56, { cwd: agents[2]!.worktreePath! }));
    rows.set('z:dev', row('z', 52));
    m.others = [
      ...tree(50, wt),
      proc(51, 1, 'notepad.exe', at + 50_000),
      ...tree(53, agents[1]!.worktreePath!),
      ...tree(54, wt, 'C:\\Tools\\other-shell.exe'),
      ...tree(55, wt),
      ...tree(56, null),
    ];
    await svc.cleanUpAfterCrash();
    expect(m.kill.mock.calls.map((c) => c[0])).toEqual([50, 56]);
    expect(reports).toEqual([
      ['a', "Stopped Pip's dev server on port 5173, left running when the app last closed."],
      ['f', "Stopped Fern's dev server on port 5173, left running when the app last closed."],
    ]);
    expect(rows.size).toBe(0);
  });

  it('after a crash, keeps the row of a server started while it was looking', async () => {
    const at = Date.now() - 60_000;
    const row = {
      agentId: 'a',
      name: 'dev',
      roomId: 'r1',
      port: 5173,
      cwd: 'x',
      executable: CMD,
      commandLine: `${CMD} /c x`,
    };
    rows.set('a:dev', { ...row, pid: 50, startedAt: at });
    const scan = m.scanner.list;
    m.scanner.list = () => {
      rows.set('a:dev', { ...row, pid: 1234, startedAt: Date.now() });
      return scan();
    };
    await svc.cleanUpAfterCrash();
    expect(rows.get('a:dev')?.pid).toBe(1234);
  });

  it('works out a room’s setup for its settings, or why it gets none', async () => {
    mkdirSync(join(dir, 'r1'));
    writeFileSync(join(dir, 'r1', 'package.json'), JSON.stringify({ scripts: { dev: 'astro dev' } }));
    expect(await svc.setup('r1')).toEqual({
      roomId: 'r1',
      command: 'npm run dev -- --port 4321',
      port: 4321,
      node: '22.12.0',
      nodeWhy: "the machine's Node",
    });
    // Looking doesn't give the room a port.
    expect(rooms[0]!.dev.port).toBeNull();
    const none = await svc.setup('r2');
    expect(none).toMatchObject({
      command: null,
      node: null,
      reason: expect.stringMatching(/no package\.json/),
    });
  });

  it('fails when the Node the room asks for isn’t installed', async () => {
    rooms = [room('r1', { node: '18' })];
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      /asks for Node 18, which isn't installed\. Installed: 22\.12\.0\./,
    );
  });
  describe('named processes (ME-159)', () => {
    it('runs a named command beside the dev script, with a free port for {port}', async () => {
      await svc.start('a', 'self');
      const api = await svc.start('a', 'self', { name: 'api', command: 'node api.js --port {port}' });
      // 5174 is Shed's.
      expect(api).toMatchObject({
        name: 'api',
        port: 5175,
        url: 'http://localhost:5175/',
        status: 'running',
      });
      expect(m.spawned[1]).toMatchObject({
        command: 'node api.js --port 5175',
        cwd: agents[0]!.worktreePath,
      });
      expect(svc.ofAgent('a').map((s) => s.name)).toEqual(['dev', 'api']);
      expect([...rows.keys()]).toEqual(['a:dev', 'a:api']);
      // The room's port stays the dev script's.
      expect(rooms[0]!.dev.port).toBe(5173);
    });

    it('a command with no port is ready once it runs, and is told by name', async () => {
      const w = await svc.start('a', 'self', { name: 'watch', command: 'tsc --watch' });
      expect(w).toMatchObject({ name: 'watch', port: null, url: null, status: 'running' });
      expect(m.spawned[0]!.env.PORT).toBeUndefined();
      expect(rooms[0]!.dev.port).toBeNull();
      expect(svc.urlOf('a', 'watch')).toBeNull();
      m.crash(m.spawned[0]!.pid, 2);
      await vi.waitFor(() =>
        expect(reports).toEqual([
          ['a', expect.stringMatching(/^Its "watch" process stopped\. It exited with code 2\./)],
        ]),
      );
    });

    it('a command that exits at once fails its start, even when ready right away', async () => {
      svc = build({ settleMs: 1_000 });
      const start = svc.start('a', 'self', { name: 'oops', command: 'nope', ready: 'now' });
      await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
      m.children.get(m.spawned[0]!.pid)!.stderr.emit('data', "'nope' is not recognized\n");
      m.crash(m.spawned[0]!.pid);
      await expect(start).rejects.toThrow(
        /"nope" exited before it got going\. Its last output:\n'nope' is not recognized$/,
      );
    });

    it('waits for a line of its output when told to, and stops it if none comes', async () => {
      const start = svc.start('a', 'self', {
        name: 'hook',
        command: 'stripe listen',
        ready: { output: 'Ready! .*secret' },
      });
      await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
      const child = m.children.get(m.spawned[0]!.pid)!;
      child.stdout.emit('data', 'Getting ready...\nReady! Your webhook signing ');
      await new Promise((r) => setTimeout(r, 20));
      expect(svc.get('a', 'hook')?.status).toBe('starting');
      // The rest of the line comes in the next chunk.
      child.stdout.emit('data', 'secret is whsec_x\n');
      expect((await start).status).toBe('running');

      await expect(
        svc.start('a', 'self', { name: 'quiet', command: 'stripe listen --x', ready: { output: 'never' } }),
      ).rejects.toThrow(/No line of its output matched "never" after 0 s, so it was stopped/);
    });

    it('runs in another of its worktrees given by dir, and refuses folders outside them', async () => {
      const repo = join(dir, 'worktrees', 'attached', 'a');
      mkdirSync(join(repo, 'web'), { recursive: true });
      agents[0] = { ...agents[0]!, repoWorktrees: [{ path: repo }] as Agent['repoWorktrees'] };
      await svc.start('a', 'self', { name: 'web', command: 'serve-it', dir: join(repo, 'web') });
      expect(m.spawned[0]!.cwd).toBe(join(repo, 'web'));
      await expect(svc.start('a', 'self', { name: 'x', command: 'y', dir: dir })).rejects.toThrow(
        /isn't in one of Pip's worktrees/,
      );
      await expect(svc.start('a', 'self', { name: 'x', command: 'y', dir: '..' })).rejects.toThrow(
        /isn't in one of Pip's worktrees/,
      );
      await expect(svc.start('a', 'self', { name: 'x', command: 'y', dir: 'missing' })).rejects.toThrow(
        /doesn't exist/,
      );
      // Giving up that worktree stops what runs there, and only that.
      await svc.start('a', 'self', { name: 'watch', command: 'tsc --watch' });
      await svc.stopIn('a', repo);
      expect(svc.ofAgent('a').map((s) => s.name)).toEqual(['watch']);
    });

    it('resolves env references at each start, and never shows their values', async () => {
      const wt = agents[0]!.worktreePath!;
      writeFileSync(join(wt, '.env.local'), 'STRIPE_KEY="sk_test_made_up_123"\n');
      const runForValue = vi.fn(() => Promise.resolve('tok-from-cmd\n'));
      svc = build({ runForValue });
      const s = await svc.start('a', 'self', {
        name: 'hook',
        command: 'listen',
        env: {
          STRIPE_KEY: { file: '.env.local', key: 'STRIPE_KEY' },
          TOKEN: { command: 'vault read x' },
          PLAIN: { value: 'plain-value-9' },
        },
      });
      expect(m.spawned[0]!.env).toMatchObject({
        STRIPE_KEY: 'sk_test_made_up_123',
        TOKEN: 'tok-from-cmd',
        PLAIN: 'plain-value-9',
      });
      expect(s.env).toEqual(['STRIPE_KEY', 'TOKEN', 'PLAIN']);
      m.children.get(m.spawned[0]!.pid)!.stdout.emit('data', 'using sk_test_made_up_123 and tok-from-cmd\n');
      expect(svc.logs('a', 'hook')).toBe('using [STRIPE_KEY] and [TOKEN]');
      const shown = JSON.stringify([svc.list(), [...rows.values()]]);
      for (const v of ['sk_test_made_up_123', 'tok-from-cmd', 'plain-value-9'])
        expect(shown).not.toContain(v);

      // A restart reads them again.
      writeFileSync(join(wt, '.env.local'), 'STRIPE_KEY=sk_test_changed\n');
      await svc.around('a', () => Promise.resolve());
      await vi.waitFor(() => expect(m.spawned).toHaveLength(2));
      expect(m.spawned[1]!.env.STRIPE_KEY).toBe('sk_test_changed');
      expect(runForValue).toHaveBeenCalledTimes(2);
    });

    it('a value split across two chunks of output is still hidden', async () => {
      await svc.start('a', 'self', { name: 'p', command: 'x', env: { KEY: { value: 'abcdef123' } } });
      const child = m.children.get(m.spawned[0]!.pid)!;
      child.stdout.emit('data', 'key abc');
      child.stdout.emit('data', 'def123 ok');
      child.stdout.emit('end');
      expect(svc.logs('a', 'p')).toBe('key [KEY] ok');
    });

    it('refuses bad env references before running anything', async () => {
      const start = (env: Record<string, unknown>) =>
        svc.start('a', 'self', { name: 'p', command: 'x', env: env as never });
      await expect(start({ 'NOT OK': { value: 'x' } })).rejects.toThrow(/can't be the name/);
      await expect(start({ ANTHROPIC_API_KEY: { value: 'x' } })).rejects.toThrow(
        /never sets ANTHROPIC_API_KEY/,
      );
      await expect(start({ K: { file: 'none.env', key: 'K' } })).rejects.toThrow(
        /Couldn't read .*none\.env for K/,
      );
      writeFileSync(join(agents[0]!.worktreePath!, '.env'), 'OTHER=1\n');
      await expect(start({ K: { file: '.env', key: 'K' } })).rejects.toThrow(/has no K, for K/);
      svc = build({ runForValue: () => Promise.resolve('  \n') });
      await expect(start({ K: { command: 'echo' } })).rejects.toThrow(/printed nothing/);
      svc = build({ runForValue: () => Promise.reject(new Error('not logged in')) });
      await expect(start({ K: { command: 'vault' } })).rejects.toThrow(
        /"vault" \(for K\) failed: not logged in/,
      );
      expect(m.spawned).toHaveLength(0);
    });

    it('reuses one running as asked, and restarts one asked for another way', async () => {
      await svc.start('a', 'self', { name: 'w', command: 'tsc --watch' });
      await svc.start('a', 'self', { name: 'w', command: 'tsc --watch' });
      expect(m.spawned).toHaveLength(1);
      await svc.start('a', 'self', { name: 'w', command: 'tsc -w -p app' });
      expect(m.spawned).toHaveLength(2);
      expect(m.kill).toHaveBeenCalledWith(m.spawned[0]!.pid);
      expect(svc.ofAgent('a')).toHaveLength(1);
    });

    it('stops one by name or all of an agent’s, and restarts all of them around a branch switch', async () => {
      await svc.start('a', 'switch');
      await svc.start('a', 'self', { name: 'w', command: 'tsc --watch' });
      await svc.start('a', 'self', { name: 'api', command: 'api --port {port}' });
      await svc.around('a', () => {
        expect(svc.ofAgent('a')).toEqual([]);
        return Promise.resolve();
      });
      await vi.waitFor(() => expect(svc.ofAgent('a').every((s) => s.status === 'running')).toBe(true));
      expect(svc.ofAgent('a').map((s) => [s.name, s.port])).toEqual([
        ['dev', 5173],
        ['w', null],
        ['api', 5175],
      ]);
      await svc.stop('a', 'w');
      expect(svc.ofAgent('a').map((s) => s.name)).toEqual(['dev', 'api']);
      await svc.stop('a');
      expect(svc.ofAgent('a')).toEqual([]);
      expect(rows.size).toBe(0);
    });

    it('switching the dev script leaves the agent’s other processes running', async () => {
      await svc.start('a', 'self', { name: 'w', command: 'tsc --watch' });
      await svc.start('b', 'switch');
      await svc.start('a', 'switch');
      expect(svc.list().map((s) => `${s.agentName}:${s.name}`)).toEqual(['Pip:w', 'Pip:dev']);
    });

    it('runs an Electron dev script, ready once it runs, with no port', async () => {
      agents = [agent('c', 'Wren', 'r1', makeWorktree('c', { scripts: { dev: 'electron-forge start' } }))];
      const s = await svc.start('c', 'switch');
      expect(s).toMatchObject({ name: 'dev', port: null, status: 'running', command: 'npm run dev' });
      expect(rooms[0]!.dev.port).toBeNull();
      // Nothing to wait for on a port it doesn't have.
      await expect(svc.start('c', 'self', { ready: 'port' })).rejects.toThrow(
        /dev script takes no port, so it can't be ready by one/,
      );
    });

    it('a custom process on a port leaves the room’s port for its dev script to take', async () => {
      const w = await svc.start('a', 'self', { name: 'site', command: 'serve -l {port}' });
      expect(w.port).not.toBeNull();
      expect(rooms[0]!.dev.port).toBeNull();
    });

    it('hides values that overlap as one, so no part of either shows', () => {
      const both = [
        ['A', 'SECRET123'],
        ['B', '123456'],
      ] as const;
      expect(hideSecrets('at SECRET123456 end', both)).toBe('at [A] end');
      expect(hideSecrets('123456SECRET123', both)).toBe('[B]SECRET123'.replace('SECRET123', '[A]'));
      expect(hideSecrets('aaaa', [['C', 'aa']])).toBe('[C]');
    });

    it('hides a value of several lines line by line, as output comes', () => {
      const key = '-----BEGIN KEY-----\nabc123\n-----END KEY-----';
      expect(hideSecrets('got -----BEGIN KEY-----', [['KEY', key]])).toBe('got [KEY]');
      expect(hideSecrets('abc123', [['KEY', key]])).toBe('[KEY]');
      expect(hideSecrets(`all of it: ${key}`, [['KEY', key]])).toBe('all of it: [KEY]');
    });

    it('reads no env reference again for one already running as asked', async () => {
      const runForValue = vi.fn(() => Promise.resolve('tok-from-cmd\n'));
      svc = build({ runForValue });
      const spec = { name: 'hook', command: 'listen', env: { TOKEN: { command: 'vault read x' } } };
      await svc.start('a', 'self', spec);
      await svc.start('a', 'self', spec);
      expect(runForValue).toHaveBeenCalledTimes(1);
      expect(m.spawned).toHaveLength(1);
      // Asked for another way, it starts again, reading them again.
      await svc.start('a', 'self', { ...spec, command: 'listen --v' });
      expect(runForValue).toHaveBeenCalledTimes(2);
      expect(m.spawned).toHaveLength(2);
    });

    it('refuses a command naming a value from a file or a command, before reading or running anything', async () => {
      const runForValue = vi.fn(() => Promise.resolve('tok'));
      svc = build({ runForValue });
      const env = { TOKEN: { command: 'vault read x' } };
      for (const command of [
        'use %TOKEN%',
        'use %token%',
        'use $TOKEN',
        'use ${TOKEN}',
        'use $env:TOKEN',
        'use !TOKEN!',
        'use %TOKEN:~0,4%',
        'use !TOKEN:a=b!',
        'use ${env:TOKEN}',
      ])
        await expect(svc.start('a', 'self', { name: 'p', command, env })).rejects.toThrow(
          /The command it runs names TOKEN \(.+\), so the shell would put its value on the command line/,
        );
      expect(runForValue).not.toHaveBeenCalled();
      expect(m.spawned).toHaveLength(0);
      // Another name that starts the same, or a { value } (shown in the chat anyway), is fine.
      await svc.start('a', 'self', { name: 'p', command: 'use $TOKENS', env });
      await svc.start('a', 'self', { name: 'q', command: 'use %PLAIN%', env: { PLAIN: { value: 'v' } } });
      expect(m.spawned).toHaveLength(2);
      expect(runForValue).toHaveBeenCalledTimes(1);
      // The room's dev script, when no command is given, is read for it too.
      agents = [agent('c', 'Wren', 'r1', makeWorktree('c', { scripts: { dev: 'next dev --token $TOKEN' } }))];
      await expect(svc.start('c', 'self', { env })).rejects.toThrow(/names TOKEN \(\$TOKEN\)/);
      // So is every script beside it, however it would be run: by name, quoted, npm:/pnpm:/deno:, a
      // glob, brace or regex selector, an alias (npm t) or a lifecycle (npm i runs prepare), or not at all.
      for (const [id, name, command, scripts] of [
        ['d', 'Fern', 'npm run serve', { serve: 'pnpm inner', inner: 'next start --t %TOKEN%' }],
        ['e', 'Ash', 'npm run -s dev', { dev: 'next dev', predev: 'curl -H "A: $TOKEN" x' }],
        ['f', 'Moss', 'concurrently "pnpm:web" "deno:api"', { web: 'next dev', api: 'node s.js --k $TOKEN' }],
        ['g', 'Reed', 'run-p "dev:{api,web}"', { 'dev:web': 'next dev', 'dev:api': 'node s.js --k $TOKEN' }],
        [
          'h',
          'Sorrel',
          'npm i && npm run "dev server"',
          { 'dev server': 'next dev', prepare: 'husky --t $TOKEN' },
        ],
        ['j', 'Yarrow', `run-p ${'a*'.repeat(30)}b`, { [`${'a'.repeat(60)}`]: 'node s.js --k $TOKEN' }],
        ['k', 'Vetch', 'npm run dev', { dev: 'next dev', deploy: 'vercel --token $TOKEN' }],
      ] as const) {
        agents.push(agent(id, name, 'r1', makeWorktree(id, { scripts })));
        await expect(svc.start(id, 'self', { name: 's', command, env })).rejects.toThrow(
          /Its package.json script ".+" names TOKEN \((\$TOKEN|%TOKEN%)\)/,
        );
      }
      expect(runForValue).toHaveBeenCalledTimes(1);
      // Scripts are read only for a value from a file or a command; one every object has isn't a script.
      await svc.start('k', 'self', { name: 's', command: 'npm run dev', env: { TOKEN: { value: 'v' } } });
      agents.push(agent('l', 'Burnet', 'r1', makeWorktree('l', { scripts: { dev: 'next dev' } })));
      await svc.start('l', 'self', { name: 't', command: 'yarn constructor', env });
      expect(runForValue).toHaveBeenCalledTimes(2);
    });

    it('waits as long as asked for one to be ready, within bounds', async () => {
      svc = build({ readyTimeoutMs: 10 });
      const start = svc.start('a', 'self', {
        name: 'site',
        command: 'next build && next start -p {port}',
        ready: { output: 'Ready in' },
        waitSeconds: 1,
      });
      await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 100));
      m.children.get(m.spawned[0]!.pid)!.stdout.emit('data', 'Ready in 2.1s\n');
      expect((await start).status).toBe('running');
      // Asked again without the wait once it's up, it keeps running: the wait only counts at a start.
      await svc.start('a', 'self', {
        name: 'site',
        command: 'next build && next start -p {port}',
        ready: { output: 'Ready in' },
      });
      expect(m.spawned).toHaveLength(1);
      for (const waitSeconds of [0, 0.5, 1801])
        await expect(svc.start('a', 'self', { name: 'x', command: 'y', waitSeconds })).rejects.toThrow(
          /1 to 1800 seconds/,
        );
    });

    it('runs two processes for one agent: an upstream on its own port, and a build then start on one it is given', async () => {
      const env = {
        API_URL: { value: 'http://localhost:3941' },
        NODE_OPTIONS: { value: '--import=./tests/local/preload.mjs' },
      };
      // Its port is its own (3941), so it's ready by its output, not a port the app gives.
      const upstream = svc.start('a', 'self', {
        name: 'upstream',
        command: 'node tests/local/upstream.mjs',
        ready: { output: 'listening on 3941' },
        env,
      });
      await vi.waitFor(() => expect(m.spawned).toHaveLength(1));
      m.children.get(m.spawned[0]!.pid)!.stdout.emit('data', 'upstream listening on 3941\n');
      expect(await upstream).toMatchObject({ port: null, status: 'running' });
      const site = await svc.start('a', 'self', {
        name: 'site',
        command: 'npx next build && npx next start -p {port}',
        waitSeconds: 600,
        env,
      });
      expect(site.status).toBe('running');
      expect(svc.ofAgent('a').map((s) => [s.name, s.status])).toEqual([
        ['upstream', 'running'],
        ['site', 'running'],
      ]);
      expect(m.spawned[1]!.command).toBe(`npx next build && npx next start -p ${site.port}`);
      expect(m.spawned[1]!.env).toMatchObject({
        NODE_OPTIONS: '--import=./tests/local/preload.mjs',
        PORT: String(site.port),
      });
    });

    it('cuts a line too long to wait for without splitting a value', async () => {
      const secrets = [['KEY', 'abcdef123']] as const;
      // Cut anywhere, what shows now never ends with part of a value, and the rest is all kept.
      for (let at = 0; at < 9; at++) {
        const line = `${'x'.repeat(20 - at)}abcdef123${'y'.repeat(at)}`;
        const { head, tail, from } = cutLine(line, secrets);
        expect(from).toBe(0);
        expect(line.endsWith(tail)).toBe(true);
        expect(head).not.toMatch(/a$|ab$|abc$|abcd$|abcde$|abcdef$|abcdef1$|abcdef12$/);
      }
      // A short value inside a long one's beginning doesn't keep the long one from being found whole.
      const both = [
        ['DEBUG', '1'],
        ['TOKEN', 'sk_live_1abcdefgh'],
      ] as const;
      const cut = cutLine(`${'x'.repeat(30)}sk_live_1ab`, both);
      expect(cut.head).toBe('x'.repeat(25));
      expect(hideSecrets(`${cut.tail}cdefgh more`, both, cut.from)).toBe('xxxxx[TOKEN] more');
      // One only begun at the end stays in the tail, to be whole with the next piece.
      expect(cutLine(`${'x'.repeat(20)}abcd`, secrets)).toEqual({
        head: 'x'.repeat(16),
        tail: 'xxxxabcd',
        from: 0,
      });

      // Values overlapping end to end, cut mid-value and finished in the next piece: no part shows.
      for (const [value, first, next] of [
        ['s3cr3ts3cr3t', `${'s3cr3t'.repeat(11_000)}s3c`, 'r3t\nend\n'],
        ['aa', 'a'.repeat(70_000), 'ab\nend\n'],
        ['==', '='.repeat(70_001), '=b\nend\n'],
        // A colour code the next piece finishes, inside a value at the cut.
        ['abcdef', `${'x'.repeat(70_000)}abc\x1b[3`, '1mdef\nend\n'],
        ['aa', `${'a'.repeat(70_000)}\x1b[`, '0ma\nend\n'],
        // A code that never ends is cut like text, not held whole.
        ['zz', `\x1b[${'1'.repeat(70_000)}`, '1\nend\n'],
      ] as const) {
        svc = build();
        await svc.start('a', 'self', { name: 'p', command: 'x', env: { V: { value } } });
        const child = m.children.get(m.spawned.at(-1)!.pid)!;
        child.stdout.emit('data', first);
        child.stdout.emit('data', next);
        const logs = svc.logs('a', 'p');
        expect(logs).toMatch(/end$/);
        expect(logs.replace(/end$/, '').replace(/\[V\]/g, '')).not.toMatch(new RegExp(`[${value}]`));
      }
      svc = build();

      await svc.start('a', 'self', { name: 'p', command: 'x', env: { KEY: { value: 'abcdef123' } } });
      const child = m.children.get(m.spawned.at(-1)!.pid)!;
      child.stdout.emit('data', `${'x'.repeat(64 * 1024 - 2)}abcd`);
      child.stdout.emit('data', 'ef123 end\n');
      const logs = svc.logs('a', 'p');
      expect(logs).not.toMatch(/abc|ef123/);
      expect(logs.replace('\n', '')).toBe(`${'x'.repeat(64 * 1024 - 2)}[KEY] end`);
    });

    it('hides a value it holds where a leftover process holding the port is named', async () => {
      await svc.start('a', 'self', { name: 'p', command: 'x', env: { KEY: { value: 'abcdef123' } } });
      rooms = [room('r1', { port: 5173 }), rooms[1]!];
      m.others = [proc(77, 3, `node ${agents[1]!.worktreePath}\\server.js --key abcdef123`)];
      m.listening.set(5173, 77);
      await svc.start('a', 'switch');
      expect(reports.map(([, text]) => text).join('\n')).toMatch(/--key \[KEY\]/);
      expect(JSON.stringify(reports)).not.toContain('abcdef123');
    });

    it('after a crash, names a process by its name', async () => {
      const at = Date.now() - 60_000;
      const command = `${CMD} /d /s /c "tsc --watch"`;
      rows.set('a:w', {
        agentId: 'a',
        name: 'w',
        roomId: 'r1',
        pid: 60,
        port: null,
        cwd: agents[0]!.worktreePath!,
        startedAt: at,
        executable: CMD,
        commandLine: command,
      });
      m.others = [{ ...proc(60, 1, command, at + 100), executable: CMD }];
      await svc.cleanUpAfterCrash();
      expect(reports).toEqual([['a', `Stopped Pip's "w" process, left running when the app last closed.`]]);
    });
  });
});
