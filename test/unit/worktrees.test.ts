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
});
