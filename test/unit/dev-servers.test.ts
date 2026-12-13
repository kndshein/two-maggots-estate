import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DevServerService, type DevServerDeps, type SpawnServer } from '../../src/core/dev/dev-servers';
import type { DevServerRow } from '../../src/core/db';
import { descendants, STOP_IT_YOURSELF, type ProcessInfo } from '../../src/core/util/processes';
import type { Agent, Room, RoomDevConfig } from '../../src/shared/models';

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
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    this.children.set(pid, child);
    this.spawned.push({ command, cwd: opts.cwd, env: opts.env, pid });
    const port = Number(opts.env.PORT);
    if (this.autoListen) queueMicrotask(() => this.children.has(pid) && this.listening.set(port, pid));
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
        put: (r) => void rows.set(r.agentId, r),
        remove: (id, pid) => {
          if (pid === undefined || rows.get(id)?.pid === pid) rows.delete(id);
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
    expect(rows.get('a')).toMatchObject({ port: 5173, pid: m.spawned[0]!.pid });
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
    m.others.push({ pid: mossPid, ppid: 1, commandLine: 'cmd /c npm run dev' });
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
    const firstFailed = expect(first).rejects.toThrow('It was stopped before it answered.');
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
    expect([...rows.keys()]).toEqual(['b']);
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
    m.others = [
      { pid: 77, ppid: 3, commandLine: `node ${agents[1]!.worktreePath}\\node_modules\\vite\\bin\\vite.js` },
    ];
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

  it('fails, naming it, when an unrelated program holds the port, and stops nothing', async () => {
    rooms = [room('r1', { port: 4321 })];
    m.others = [{ pid: 9152, ppid: 1, commandLine: 'node C:\\elsewhere\\astro.js dev' }];
    m.listening.set(4321, 9152);
    await expect(svc.start('a', 'switch')).rejects.toThrow(
      /Port 4321 is in use by PID 9152 \(node C:\\elsewhere\\astro\.js dev\)\. Stop it, or give the room another port/,
    );
    expect(m.kill).not.toHaveBeenCalled();
    expect(m.spawned).toHaveLength(0);
  });

  it('fails when something it can’t see answers on the port', async () => {
    rooms = [room('r1', { port: 5173 })];
    m.hidden.add(5173);
    await expect(svc.start('a', 'switch')).rejects.toThrow(/in use by a program the app can't see/);
  });

  it('says when a left-behind server on the port won’t stop', async () => {
    rooms = [room('r1', { port: 5173 })];
    m.others = [{ pid: 77, ppid: 3, commandLine: `node ${agents[1]!.worktreePath}\\vite.js` }];
    m.listening.set(5173, 77);
    m.stubborn.add(77);
    await expect(svc.start('a', 'switch')).rejects.toThrow(/held by .* and it wouldn't stop/);
    expect(reports[0]![1]).toMatch(/^Couldn't stop /);
    expect(reports[0]![1].endsWith(STOP_IT_YOURSELF)).toBe(true);
  });

  it('refuses rooms that get no server, saying why', async () => {
    agents = [agent('c', 'Wren', 'r1', makeWorktree('c', { scripts: { dev: 'electron-forge start' } }))];
    await expect(svc.start('c', 'switch')).rejects.toThrow(/starts an Electron app/);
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
    await expect(start).rejects.toThrow(/stopped before it answered/);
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
    rows.set('a', { agentId: 'a', roomId: 'r1', pid: 50, port: 5173, cwd: 'x', startedAt: at });
    rows.set('b', { agentId: 'b', roomId: 'r1', pid: 51, port: 5175, cwd: 'x', startedAt: at });
    rows.set('z', { agentId: 'z', roomId: 'r1', pid: 52, port: 5176, cwd: 'x', startedAt: at });
    m.others = [
      { pid: 50, ppid: 1, commandLine: 'cmd /c npm run dev', startedAt: at + 200 },
      // Its pid went to another program since.
      { pid: 51, ppid: 1, commandLine: 'notepad.exe', startedAt: at + 50_000 },
    ];
    await svc.cleanUpAfterCrash();
    expect(m.kill.mock.calls.map((c) => c[0])).toEqual([50]);
    expect(reports).toEqual([
      ['a', "Stopped Pip's dev server on port 5173, left running when the app last closed."],
    ]);
    expect(rows.size).toBe(0);
  });

  it('after a crash, keeps the row of a server started while it was looking', async () => {
    const at = Date.now() - 60_000;
    rows.set('a', { agentId: 'a', roomId: 'r1', pid: 50, port: 5173, cwd: 'x', startedAt: at });
    const scan = m.scanner.list;
    m.scanner.list = () => {
      rows.set('a', { agentId: 'a', roomId: 'r1', pid: 1234, port: 5173, cwd: 'x', startedAt: Date.now() });
      return scan();
    };
    await svc.cleanUpAfterCrash();
    expect(rows.get('a')?.pid).toBe(1234);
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
});
