import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
// @ts-expect-error: node-pty ships no types for this file; it's the function its Windows agent joins arguments with.
import { argsToCommandLine } from 'node-pty/lib/windowsPtyAgent';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { ptyCommand, TerminalService, type PtyLike } from '../../src/core/terminal/terminal-service';
import { FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

class FakePty implements PtyLike {
  written: string[] = [];
  killed = false;
  private onDataFn: (d: string) => void = () => undefined;
  private onExitFn: (e: { exitCode: number }) => void = () => undefined;
  onData(fn: (d: string) => void) {
    this.onDataFn = fn;
  }
  onExit(fn: (e: { exitCode: number }) => void) {
    this.onExitFn = fn;
  }
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
  kill() {
    this.killed = true;
  }
  print(d: string) {
    this.onDataFn(d);
  }
  exit(code = 0) {
    this.onExitFn({ exitCode: code });
  }
}

describe('TerminalService', () => {
  let dir: string;
  let repos: Repos;
  let agents: AgentManager;
  let terminals: TerminalService;
  let spawned: Array<{ file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; pty: FakePty }>;
  let changes: number;
  let agentId: string;
  let engine: FakeEngine;

  beforeEach(async () => {
    // Full path: rooms store folders that way (no Windows short names).
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-term-')));
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    repos = createRepos(openDatabase(':memory:'));
    const rooms = new RoomRegistry(repos.rooms);
    const roomId = rooms.createRepoRoom({ path: join(dir, 'repo'), name: 'Workshop' }).id;
    engine = new FakeEngine();
    const engines = { claude: engine };
    agents = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines,
      loginStatus: () => ({ ok: true, detail: 'ok' }),
    });
    spawned = [];
    changes = 0;
    terminals = new TerminalService({
      agents,
      engines,
      spawn: (file, args, o) => {
        const pty = new FakePty();
        spawned.push({ file, args, cwd: o.cwd, env: o.env, pty });
        return pty;
      },
      events: { data: () => undefined, changed: () => changes++ },
    });
    agentId = (await agents.create({ roomId, name: 'Pip' })).id;
    repos.agents.setSessionId(agentId, 'sess-1');
  });

  afterEach(async () => {
    terminals.closeAll();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs the engine’s TUI on the agent’s session, in its folder, without API keys', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    try {
      await terminals.openFor(agentId, { cols: 80, rows: 24 });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    const s = spawned[0]!;
    const cmd = ptyCommand('fake', ['--resume', 'sess-1']);
    expect([s.file, ...s.args]).toEqual([cmd.file, ...cmd.args]);
    expect(s.cwd).toBe(join(dir, 'repo'));
    expect(s.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(changes).toBe(1);
  });

  it('opens one terminal when asked twice at once', async () => {
    const [a, b] = await Promise.all([
      terminals.openFor(agentId, { cols: 80, rows: 24 }),
      terminals.openFor(agentId, { cols: 80, rows: 24 }),
    ]);
    expect(a.id).toBe(b.id);
    expect(spawned).toHaveLength(1);
  });

  it('pauses chat while open, keeps recent output, and hands back on close', async () => {
    const { id } = await terminals.openFor(agentId, { cols: 80, rows: 24 });
    await expect(agents.send(agentId, 'hi')).rejects.toThrow(/terminal/);
    spawned[0]!.pty.print('hello from claude');
    // Opening again reattaches to the same terminal with what it printed.
    expect(await terminals.openFor(agentId, { cols: 80, rows: 24 })).toEqual({
      id,
      backlog: 'hello from claude',
    });
    expect(spawned).toHaveLength(1);
    terminals.write(id, 'x');
    expect(spawned[0]!.pty.written).toEqual(['x']);
    terminals.close(id);
    expect(spawned[0]!.pty.killed).toBe(true);
    expect(terminals.list()).toEqual([]);
    await agents.send(agentId, 'hi');
  });

  it('refuses an engine’s terminal that is blocked, without stopping the agent’s turn', async () => {
    Object.assign(engine, { terminalBlocked: () => 'Your settings run actions without asking.' });
    await agents.send(agentId, PROMPTS.long);
    await expect(terminals.openFor(agentId, { cols: 80, rows: 24 })).rejects.toThrow(/without asking/);
    expect(spawned).toHaveLength(0);
    expect(repos.agents.get(agentId)?.status).not.toBe('stopped');
    await expect(agents.send(agentId, 'still here')).resolves.toBeUndefined();
  });

  it('hands back when the TUI exits by itself', async () => {
    await terminals.openFor(agentId, { cols: 80, rows: 24 });
    spawned[0]!.pty.exit(0);
    expect(terminals.list()).toEqual([]);
    await agents.send(agentId, 'hi');
  });
});

describe('ptyCommand', () => {
  it('runs scripts through cmd.exe on Windows, executables directly', () => {
    expect(ptyCommand('C:\\bin\\claude.exe', ['--resume', 'x'], 'win32')).toEqual({
      file: 'C:\\bin\\claude.exe',
      args: ['--resume', 'x'],
    });
    expect(ptyCommand('claude', [], 'win32')).toEqual({ file: 'cmd.exe', args: ['/d', '/c', 'claude'] });
    expect(ptyCommand('claude', ['--resume', 'x'], 'linux')).toEqual({
      file: 'claude',
      args: ['--resume', 'x'],
    });
  });
});

describe.runIf(process.platform === 'win32')('the terminal’s command line on Windows', () => {
  // As node-pty joins it (its own function), then as the program reads it back.
  const argvFrom = (file: string, args: string[]) => {
    const cmd = ptyCommand(file, args, 'win32');
    const line = (argsToCommandLine(cmd.file, cmd.args) as string).slice(
      argsToCommandLine(cmd.file, []).length + 1,
    );
    const out = spawnSync(cmd.file, [line], {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
      windowsHide: true,
    });
    return JSON.parse(out.stdout) as string[];
  };
  const dir = 'C:\\Users\\Some One\\AppData\\Roaming\\Two Maggots Estate\\worktrees\\r1\\pip\\my api';
  // `--` so node leaves --add-dir to the script, as claude would take it.
  const args = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', '--add-dir', dir];

  it('keeps a folder with spaces as one argument, for an executable run directly', () => {
    expect(argvFrom(process.execPath, args)).toEqual(['--add-dir', dir]);
  });

  it('and for a script run through cmd.exe', () => {
    expect(argvFrom('node', args)).toEqual(['--add-dir', dir]);
  });
});
