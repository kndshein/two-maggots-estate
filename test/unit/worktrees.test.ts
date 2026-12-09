import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager, type WorkerHooks } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { slug } from '../../src/core/rooms/worktrees';
import { FAKE_PROMPTS, FAKE_REVIEWER, FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

let hasGit = true;
try {
  execFileSync('git', ['--version'], { windowsHide: true });
} catch {
  hasGit = false;
}

describe('slug', () => {
  it('makes branch- and folder-safe names', () => {
    expect(slug('Pip the Builder!')).toBe('pip-the-builder');
    expect(slug('  ')).toBe('agent');
    expect(slug('Zoë/../x')).toBe('zoe-x');
  });
});

describe.skipIf(!hasGit)('worktrees', () => {
  let dir: string;
  let repo: string;
  let repos: Repos;
  let manager: AgentManager;
  let roomId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-wt-'));
    repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    repos = createRepos(openDatabase(':memory:'));
    const rooms = new RoomRegistry(repos.rooms);
    roomId = rooms.createRepoRoom({ path: repo, name: 'Workshop' }).id;
    manager = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: { claude: new FakeEngine() },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      worktreesDir: join(dir, 'worktrees'),
    });
  });

  afterEach(async () => {
    await manager.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives each agent in a repo room its own worktree and branch', async () => {
    const a = await manager.create({ roomId, name: 'Pip' });
    const b = await manager.create({ roomId, name: 'Pip' });
    expect(a.branch).toBe('estate/pip');
    expect(b.branch).toBe('estate/pip-2');
    expect(a.worktreePath).toBe(join(dir, 'worktrees', roomId, 'pip'));
    expect(existsSync(join(a.worktreePath!, '.git'))).toBe(true);
    expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
  });

  it('asks before archiving an agent with uncommitted changes, and keeps its branch', async () => {
    const a = await manager.create({ roomId, name: 'Pip' });
    writeFileSync(join(a.worktreePath!, 'notes.txt'), 'hi');
    expect(await manager.uncommitted(a.id)).toEqual(['notes.txt']);
    await expect(manager.archive(a.id)).rejects.toThrow(/uncommitted changes in 1 file/);
    expect(existsSync(a.worktreePath!)).toBe(true);
    await manager.archive(a.id, { discardChanges: true });
    expect(existsSync(a.worktreePath!)).toBe(false);
    expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
  });

  it('removes a clean worktree on archive', async () => {
    const a = await manager.create({ roomId, name: 'Pip' });
    await manager.archive(a.id);
    expect(existsSync(a.worktreePath!)).toBe(false);
  });

  describe("switching to a Linear issue's branch", () => {
    const commit = (cwd: string, msg: string) =>
      git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', msg);

    it('creates the branch, drops the unused estate branch, and records it', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const after = await manager.useBranch(a.id, 'papa/grn-42-build-header');
      expect(after.branch).toBe('papa/grn-42-build-header');
      expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('papa/grn-42-build-header');
      // estate/pip had nothing of its own, so it's gone.
      expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toBe('');
    });

    it('keeps the estate branch if it has commits of its own', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      commit(a.worktreePath!, 'work on the estate branch');
      git(repo, 'branch', 'papa/grn-1-x', 'main');
      await manager.useBranch(a.id, 'papa/grn-1-x');
      expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
    });

    it('uses the branch from the remote when it is there, from its default branch otherwise', async () => {
      const origin = join(dir, 'origin.git');
      git(dir, 'clone', '-q', '--bare', repo, origin);
      git(repo, 'remote', 'add', 'origin', origin);
      // On the remote: an issue branch with a commit, and main moved on.
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', origin, other);
      git(other, 'switch', '-q', '-c', 'papa/grn-7-remote');
      commit(other, 'remote issue work');
      git(other, 'push', '-q', 'origin', 'papa/grn-7-remote');
      git(other, 'switch', '-q', 'main');
      commit(other, 'main moved on');
      git(other, 'push', '-q', 'origin', 'main');
      git(repo, 'fetch', '-q', 'origin');
      git(repo, 'remote', 'set-head', 'origin', 'main');

      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.useBranch(a.id, 'papa/grn-7-remote');
      expect(git(a.worktreePath!, 'log', '-1', '--format=%s').trim()).toBe('remote issue work');

      const b = await manager.create({ roomId, name: 'Moss' });
      await manager.useBranch(b.id, 'papa/grn-8-new');
      expect(git(b.worktreePath!, 'log', '-1', '--format=%s').trim()).toBe('main moved on');
      // Not tracking main: its own upstream comes with its first push.
      expect(() => git(b.worktreePath!, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow();
    });

    it("without a remote, starts a new issue branch from main, not from the worktree's other issue", async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.useBranch(a.id, 'papa/grn-1-first');
      commit(a.worktreePath!, 'unmerged work on GRN-1');
      await manager.useBranch(a.id, 'papa/grn-2-second');
      expect(git(a.worktreePath!, 'log', '--format=%s')).not.toContain('unmerged work on GRN-1');
    });

    it('refuses with uncommitted changes, or a branch another agent is on', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const b = await manager.create({ roomId, name: 'Moss' });
      writeFileSync(join(a.worktreePath!, 'wip.txt'), 'x');
      await expect(manager.useBranch(a.id, 'papa/grn-9')).rejects.toThrow(/uncommitted changes \(wip.txt\)/);
      expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
      await manager.useBranch(b.id, 'papa/grn-9');
      rmSync(join(a.worktreePath!, 'wip.txt'));
      await expect(manager.useBranch(a.id, 'papa/grn-9')).rejects.toThrow(
        /Moss already works on papa\/grn-9/,
      );
    });
  });

  describe('worker hooks (dev servers and leftovers)', () => {
    let calls: string[];
    let engine: FakeEngine;

    const hooks = (): WorkerHooks => ({
      session: (agent) => ({
        appTools: [{ name: 'dev_server', description: 'Runs it.', input: {}, run: async () => '' }],
        shellGuard: () => 'Use dev_server.',
        prompt: ` Hello ${agent.name}.`,
      }),
      leftovers: (id, text) => calls.push(`leftovers ${id} ${text}`),
      aroundBranch: async (id, fn) => {
        calls.push(`stop ${id}`);
        try {
          return await fn();
        } finally {
          calls.push(`restart ${id}`);
        }
      },
      releaseWorktree: async (id) => {
        calls.push(`release ${id}`);
      },
      roomRemoved: async (id) => {
        calls.push(`room ${id}`);
      },
      ended: (id) => calls.push(`ended ${id}`),
    });

    beforeEach(async () => {
      await manager.shutdown();
      calls = [];
      engine = new FakeEngine({ mcpTools: true });
      const rooms = new RoomRegistry(repos.rooms);
      manager = new AgentManager({
        repos,
        rooms,
        hub: new EventHub(),
        engines: { claude: engine },
        loginStatus: () => ({ ok: true, detail: 'ok' }),
        worktreesDir: join(dir, 'worktrees'),
      });
      manager.setWorkerHooks(hooks());
    });

    it('gives a worker its tools, shell guard and prompt line, and passes on what its session left running', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.send(a.id, PROMPTS.hello);
      await until(() => engine.started.length === 1);
      const opts = engine.started[0]!;
      expect(opts.appTools?.map((t) => t.name)).toEqual(['dev_server']);
      expect(opts.shellGuard?.('npm run dev')).toBe('Use dev_server.');
      expect(opts.systemPromptAppend).toContain(' Hello Pip.');
      opts.onLeftovers?.('Stopped PID 9.');
      expect(calls).toContain(`leftovers ${a.id} Stopped PID 9.`);
    });

    it('stops the dev server around a branch switch, and starts it again even if the switch fails', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.useBranch(a.id, 'papa/grn-1-x');
      expect(calls).toEqual([`stop ${a.id}`, `restart ${a.id}`]);
      writeFileSync(join(a.worktreePath!, 'wip.txt'), 'x');
      calls = [];
      await expect(manager.useBranch(a.id, 'papa/grn-2-y')).rejects.toThrow(/uncommitted/);
      expect(calls).toEqual([`stop ${a.id}`, `restart ${a.id}`]);
    });

    it('releases the worktree before removing it on archive', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.archive(a.id);
      expect(calls).toEqual([`release ${a.id}`]);
      expect(existsSync(a.worktreePath!)).toBe(false);
    });

    it('tells the hooks a room is going once its agents have stopped', async () => {
      await manager.create({ roomId, name: 'Pip' });
      await manager.removeRoom(roomId);
      expect(calls).toEqual([`room ${roomId}`]);
    });

    it('a failed turn stops its background work, and its ending is passed on', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.send(a.id, FAKE_PROMPTS.backgroundThenError);
      await until(() => engine.sessions[0]?.stoppedBackground.length === 1);
      expect(engine.sessions[0]!.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      await until(() => calls.includes(`ended ${a.id}`));
      expect(manager.backgroundTasks(a.id)).toEqual([]);
    });
  });
});
