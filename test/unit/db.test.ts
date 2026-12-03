import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, migrate, openDatabase, type Repos } from '../../src/core/db';

describe('database', () => {
  let dir: string;
  let repos: Repos;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'twerk-db-'));
    repos = createRepos(openDatabase(join(dir, 'test.sqlite')));
  });

  afterEach(() => {
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses WAL and foreign keys', () => {
    expect(repos.db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(repos.db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('applies migrations once', () => {
    migrate(repos.db);
    const applied = repos.db.prepare('SELECT name FROM schema_migrations').all();
    expect(applied).toEqual([{ name: '001_init.sql' }, { name: '002_phase3.sql' }]);
  });

  it('stores rooms with their repos', () => {
    const room = repos.rooms.create({ name: 'Hall', kind: 'workspace', path: '/w', repos: ['/w/a', '/w/b'] });
    expect(repos.rooms.list()).toEqual([room]);
    expect(room.repos).toEqual(['/w/a', '/w/b']);
    const updated = repos.rooms.update(room.id, { name: 'Library', repos: ['/w/c'] });
    expect(updated).toMatchObject({ name: 'Library', repos: ['/w/c'] });
  });

  it('stores agents, sessions and status, and resets status on start', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const agent = repos.agents.create({ roomId: room.id, name: 'Pip', engine: 'claude' });
    expect(agent).toMatchObject({
      name: 'Pip',
      engine: 'claude',
      role: 'worker',
      status: 'idle',
      sessionId: null,
    });
    repos.agents.setSessionId(agent.id, 'sess');
    repos.agents.setStatus(agent.id, 'editing');
    expect(repos.agents.get(agent.id)).toMatchObject({ sessionId: 'sess', status: 'editing' });
    repos.agents.resetStatuses();
    expect(repos.agents.get(agent.id)?.status).toBe('idle');
  });

  it('hides archived agents from the default list', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const a = repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' });
    repos.agents.archive(a.id);
    expect(repos.agents.list()).toEqual([]);
    expect(repos.agents.list({ includeArchived: true })).toHaveLength(1);
  });

  it('keeps transcript order and updates tool cards in place', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const a = repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' });
    repos.messages.add(a.id, { type: 'user', text: 'hi' });
    const tool = repos.messages.add(a.id, {
      type: 'tool',
      toolUseId: 't',
      tool: 'Bash',
      input: {},
      startedAt: 1,
    });
    repos.messages.add(a.id, { type: 'assistant', text: 'done' });
    repos.messages.updateBody(tool.id, {
      type: 'tool',
      toolUseId: 't',
      tool: 'Bash',
      input: {},
      startedAt: 1,
      ok: true,
    });
    const list = repos.messages.list(a.id);
    expect(list.map((x) => x.role)).toEqual(['user', 'tool', 'assistant']);
    expect(list[1]?.body).toMatchObject({ ok: true });
  });

  it('removes a room with its agents and transcripts', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const a = repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' });
    repos.messages.add(a.id, { type: 'user', text: 'hi' });
    repos.rooms.remove(room.id);
    expect(repos.rooms.list()).toEqual([]);
    expect(repos.agents.list({ includeArchived: true })).toEqual([]);
    expect(repos.messages.list(a.id)).toEqual([]);
  });

  it('stores settings as JSON', () => {
    expect(repos.settings.get('x')).toBeUndefined();
    repos.settings.set('x', { a: 1 });
    repos.settings.set('x', { a: 2 });
    expect(repos.settings.get('x')).toEqual({ a: 2 });
  });

  it('survives reopening the file', () => {
    repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    repos.db.close();
    repos = createRepos(openDatabase(join(dir, 'test.sqlite')));
    expect(repos.rooms.list()).toHaveLength(1);
  });
});
