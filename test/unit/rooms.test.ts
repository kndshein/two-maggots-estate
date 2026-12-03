import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { RoomRegistry } from '../../src/core/rooms/room-registry';

describe('RoomRegistry', () => {
  let dir: string;
  let repos: Repos;
  let rooms: RoomRegistry;

  const folder = (name: string, git: 'dir' | 'file' | false = false) => {
    const p = join(dir, name);
    mkdirSync(p, { recursive: true });
    if (git === 'dir') mkdirSync(join(p, '.git'));
    if (git === 'file') writeFileSync(join(p, '.git'), 'gitdir: elsewhere');
    return p;
  };

  beforeEach(() => {
    // Full path: rooms store folders that way (no Windows short names).
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-rooms-')));
    repos = createRepos(openDatabase(':memory:'));
    rooms = new RoomRegistry(repos.rooms);
  });

  afterEach(() => {
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds a repo room named after its folder', () => {
    const room = rooms.createRepoRoom({ path: folder('greenhouse', 'dir') });
    expect(room).toMatchObject({ name: 'greenhouse', kind: 'repo', repos: [] });
  });

  it('accepts a worktree (.git file)', () => {
    expect(rooms.createRepoRoom({ path: folder('wt', 'file'), name: 'Worktree' }).name).toBe('Worktree');
  });

  it('stores the full real path, whatever form it was given in', () => {
    folder('ws');
    const room = rooms.createWorkspaceRoom({ path: join(dir, 'ws', '..', 'ws') });
    expect(room.path).toBe(realpathSync.native(join(dir, 'ws')));
  });

  it('refuses a repo room without .git', () => {
    expect(() => rooms.createRepoRoom({ path: folder('plain') })).toThrow(/isn't a git repo/);
  });

  it('refuses a folder that does not exist', () => {
    expect(() => rooms.createRepoRoom({ path: join(dir, 'nope') })).toThrow(/not found/);
  });

  it('adds a workspace room with attached repos', () => {
    const ws = folder('ws');
    const a = folder('ws/a', 'dir');
    const room = rooms.createWorkspaceRoom({ path: ws, repos: [a] });
    expect(room).toMatchObject({ kind: 'workspace', repos: [a] });
  });

  it('refuses attaching a non-repo to a workspace', () => {
    expect(() => rooms.createWorkspaceRoom({ path: folder('ws'), repos: [folder('ws/x')] })).toThrow(
      /isn't a git repo/,
    );
  });

  it('refuses two rooms on the same folder', () => {
    const p = folder('r', 'dir');
    rooms.createRepoRoom({ path: p });
    expect(() => rooms.createWorkspaceRoom({ path: p })).toThrow(/already uses/);
  });

  it('only lets workspace rooms attach repos', () => {
    const room = rooms.createRepoRoom({ path: folder('r', 'dir') });
    expect(() => rooms.update(room.id, { repos: [] })).toThrow(/Only workspace/);
  });
});
