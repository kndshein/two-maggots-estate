import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, migrate, openDatabase, type Repos } from '../../src/core/db';

describe('database', () => {
  let dir: string;
  let repos: Repos;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-db-'));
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
    expect(applied).toEqual([
      { name: '001_init.sql' },
      { name: '002_phase3.sql' },
      { name: '003_majordomo.sql' },
      { name: '004_needs_you.sql' },
      { name: '005_plans_and_time.sql' },
      { name: '006_delegation_reported.sql' },
      { name: '007_issue_time.sql' },
      { name: '008_auto_mode.sql' },
      { name: '009_room_limits.sql' },
    ]);
  });

  it('moves agents on the old ask-every-time default to auto mode, keeping plan and accept-edits', () => {
    // As a database from before 008 would hold them.
    repos.db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'R', 'repo', '/r', 1);
      INSERT INTO agents (id, room_id, name, engine, role, status, created_at, permission_mode) VALUES
        ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1, 'default'),
        ('a1', 'r1', 'Pip', 'claude', 'worker', 'idle', 1, 'default'),
        ('a2', 'r1', 'Wren', 'claude', 'worker', 'idle', 1, 'plan'),
        ('a3', 'r1', 'Moss', 'antigravity', 'worker', 'idle', 1, 'acceptEdits');
      DELETE FROM schema_migrations WHERE name = '008_auto_mode.sql';`);
    migrate(repos.db);
    const mode = (id: string) => repos.agents.get(id)?.permissionMode;
    expect([mode('lead'), mode('a1'), mode('a2'), mode('a3')]).toEqual([
      'auto',
      'auto',
      'plan',
      'acceptEdits',
    ]);
  });

  it('keeps agents and their chats when room_id becomes optional', () => {
    const file = join(dir, 'old.sqlite');
    const old = new Database(file);
    old.pragma('foreign_keys = ON');
    old.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const name of ['001_init.sql', '002_phase3.sql']) {
      old.exec(readFileSync(join(__dirname, '../../src/core/db/migrations', name), 'utf8'));
      old.prepare('INSERT INTO schema_migrations VALUES (?, 1)').run(name);
    }
    old.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'R', 'repo', '/r', 1);
      INSERT INTO agents (id, room_id, name, engine, status, created_at, permission_mode)
        VALUES ('a1', 'r1', 'Pip', 'claude', 'idle', 1, 'plan');
      INSERT INTO messages (id, agent_id, role, body_json, created_at)
        VALUES ('m1', 'a1', 'user', '{"type":"user","text":"hi"}', 1);`);
    old.close();

    const upgraded = createRepos(openDatabase(file));
    expect(upgraded.agents.get('a1')).toMatchObject({ roomId: 'r1', name: 'Pip', permissionMode: 'plan' });
    expect(upgraded.messages.list('a1')).toHaveLength(1);
    const lead = upgraded.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    expect(upgraded.agents.get(lead.id)).toMatchObject({ roomId: null, role: 'lead' });
    expect(upgraded.db.pragma('foreign_key_check')).toEqual([]);
    upgraded.db.close();
  });

  it('ends delegations left running by a quit', () => {
    const d = repos.delegations.create({ leadAgentId: 'l', workerAgentId: 'w', goalId: 'g', task: 'Do it' });
    expect(repos.delegations.finishAllRunning('cancelled', 'closed')).toBe(1);
    expect(repos.delegations.get(d.id)).toMatchObject({ status: 'cancelled', resultText: 'closed' });
  });

  it('logs delegations and finishes each once', () => {
    const d = repos.delegations.create({ leadAgentId: 'l', workerAgentId: 'w', goalId: 'g', task: 'Do it' });
    expect(repos.delegations.list({ status: 'running' })).toHaveLength(1);
    repos.delegations.finish(d.id, 'done', 'Done.');
    repos.delegations.finish(d.id, 'failed', 'late');
    expect(repos.delegations.get(d.id)).toMatchObject({ status: 'done', resultText: 'Done.' });
    expect(repos.delegations.list({ workerAgentId: 'w', goalId: 'g' })).toHaveLength(1);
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
