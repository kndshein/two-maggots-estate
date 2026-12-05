import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { slug } from '../../src/core/rooms/worktrees';
import { FakeEngine } from '../fakes/fake-engine';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });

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
});
