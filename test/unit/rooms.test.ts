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

  describe('dev server settings', () => {
    it('starts with none, saves what’s given, and leaves the rest', () => {
      const room = rooms.createRepoRoom({ path: folder('r', 'dir') });
      expect(room.dev).toEqual({ command: null, node: null, port: null });
      rooms.update(room.id, { dev: { command: '  pnpm dev --port {port} ', node: 'v22.12' } });
      rooms.setDevPort(room.id, 4400);
      expect(rooms.get(room.id)?.dev).toEqual({
        command: 'pnpm dev --port {port}',
        node: '22.12',
        port: 4400,
      });
    });

    it('clearing a field goes back to what the room’s files say', () => {
      const room = rooms.createRepoRoom({ path: folder('r', 'dir') });
      rooms.update(room.id, { dev: { command: 'npm start', node: '22', port: 4400 } });
      rooms.update(room.id, { dev: { command: '', node: null, port: null } });
      expect(rooms.get(room.id)?.dev).toEqual({ command: null, node: null, port: null });
    });

    it('refuses a bad Node version or port, naming the room', () => {
      const room = rooms.createRepoRoom({ path: folder('r', 'dir'), name: 'Greenhouse' });
      expect(() => rooms.update(room.id, { dev: { node: 'latest' } })).toThrow(
        "Greenhouse's dev server: Use a version like 22, 24.13 or 22.23.5.",
      );
      expect(() => rooms.update(room.id, { dev: { port: 80 } })).toThrow(/^Greenhouse's dev server: /);
      expect(() => rooms.update(room.id, { dev: { port: 4400.5 } })).toThrow(/^Greenhouse's dev server: /);
      expect(rooms.get(room.id)?.dev).toEqual({ command: null, node: null, port: null });
    });

    it('won’t give two rooms the same port', () => {
      const a = rooms.createRepoRoom({ path: folder('a', 'dir'), name: 'Greenhouse' });
      const b = rooms.createRepoRoom({ path: folder('b', 'dir'), name: 'Orchard' });
      rooms.setDevPort(a.id, 4400);
      expect(() => rooms.update(b.id, { dev: { port: 4400 } })).toThrow(
        '"Greenhouse" already uses port 4400 for its dev server.',
      );
      // Its own port again is fine.
      rooms.update(a.id, { dev: { port: 4400 } });
    });
  });
});
