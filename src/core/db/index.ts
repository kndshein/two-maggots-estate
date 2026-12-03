// The only module that runs SQL. Everything else goes through these repositories.

import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { AgentStatus, EngineId, PermissionMode } from '../../shared/agent-events';
import {
  roleForBody,
  type Agent,
  type ChatMessage,
  type MessageBody,
  type Room,
  type RoomKind,
} from '../../shared/models';

type Db = Database.Database;

const migrations = import.meta.glob('./migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Opens (or creates) the app database and brings its schema up to date. */
export function openDatabase(file: string): Db {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  );
  const applied = new Set(
    db
      .prepare('SELECT name FROM schema_migrations')
      .all()
      .map((r) => (r as { name: string }).name),
  );
  const pending = Object.keys(migrations)
    .map((path) => ({ name: path.split('/').pop() as string, sql: migrations[path] as string }))
    .filter((m) => !applied.has(m.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const m of pending) {
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(m.name, Date.now());
    })();
  }
}

interface RoomRow {
  id: string;
  name: string;
  kind: RoomKind;
  path: string;
  created_at: number;
}

interface AgentRow {
  id: string;
  room_id: string;
  name: string;
  engine: EngineId;
  model: string | null;
  role: 'worker' | 'lead';
  session_id: string | null;
  status: AgentStatus;
  worktree_path: string | null;
  branch: string | null;
  permission_mode: PermissionMode;
  created_at: number;
  archived_at: number | null;
}

interface MessageRow {
  id: string;
  agent_id: string;
  role: ChatMessage['role'];
  body_json: string;
  created_at: number;
}

function toAgent(r: AgentRow): Agent {
  return {
    id: r.id,
    roomId: r.room_id,
    name: r.name,
    engine: r.engine,
    model: r.model,
    role: r.role,
    sessionId: r.session_id,
    status: r.status,
    worktreePath: r.worktree_path,
    branch: r.branch,
    permissionMode: r.permission_mode,
    createdAt: r.created_at,
    archivedAt: r.archived_at,
  };
}

function toMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    agentId: r.agent_id,
    role: r.role,
    body: JSON.parse(r.body_json) as MessageBody,
    createdAt: r.created_at,
  };
}

export class RoomRepo {
  constructor(private readonly db: Db) {}

  list(): Room[] {
    const rows = this.db.prepare('SELECT * FROM rooms ORDER BY created_at').all() as RoomRow[];
    const repos = this.db.prepare('SELECT room_id, repo_path FROM room_repos ORDER BY repo_path').all() as {
      room_id: string;
      repo_path: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      path: r.path,
      repos: repos.filter((x) => x.room_id === r.id).map((x) => x.repo_path),
      createdAt: r.created_at,
    }));
  }

  get(id: string): Room | undefined {
    return this.list().find((r) => r.id === id);
  }

  create(input: { name: string; kind: RoomKind; path: string; repos?: string[] }): Room {
    const id = randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO rooms (id, name, kind, path, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, input.name, input.kind, input.path, now);
      this.setRepos(id, input.repos ?? []);
    })();
    return this.get(id) as Room;
  }

  update(id: string, patch: { name?: string; repos?: string[] }): Room {
    this.db.transaction(() => {
      if (patch.name !== undefined)
        this.db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(patch.name, id);
      if (patch.repos !== undefined) this.setRepos(id, patch.repos);
    })();
    const room = this.get(id);
    if (!room) throw new Error(`No room ${id}`);
    return room;
  }

  private setRepos(id: string, repos: string[]): void {
    this.db.prepare('DELETE FROM room_repos WHERE room_id = ?').run(id);
    const insert = this.db.prepare('INSERT OR IGNORE INTO room_repos (room_id, repo_path) VALUES (?, ?)');
    for (const repo of repos) insert.run(id, repo);
  }

  /** Deletes the room with its agents and their transcripts. */
  remove(id: string): void {
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM messages WHERE agent_id IN (SELECT id FROM agents WHERE room_id = ?)')
        .run(id);
      this.db.prepare('DELETE FROM agents WHERE room_id = ?').run(id);
      this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    })();
  }
}

export class AgentRepo {
  constructor(private readonly db: Db) {}

  list(opts: { includeArchived?: boolean } = {}): Agent[] {
    const sql = opts.includeArchived
      ? 'SELECT * FROM agents ORDER BY created_at'
      : 'SELECT * FROM agents WHERE archived_at IS NULL ORDER BY created_at';
    return (this.db.prepare(sql).all() as AgentRow[]).map(toAgent);
  }

  get(id: string): Agent | undefined {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined;
    return row && toAgent(row);
  }

  create(input: { roomId: string; name: string; engine: EngineId; model?: string | null }): Agent {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO agents (id, room_id, name, engine, model, status, created_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)",
      )
      .run(id, input.roomId, input.name, input.engine, input.model ?? null, Date.now());
    return this.get(id) as Agent;
  }

  setStatus(id: string, status: AgentStatus): void {
    this.db.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, id);
  }

  setSessionId(id: string, sessionId: string): void {
    this.db.prepare('UPDATE agents SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  setWorktree(id: string, worktreePath: string | null, branch: string | null): void {
    this.db
      .prepare('UPDATE agents SET worktree_path = ?, branch = ? WHERE id = ?')
      .run(worktreePath, branch, id);
  }

  setPermissionMode(id: string, mode: PermissionMode): void {
    this.db.prepare('UPDATE agents SET permission_mode = ? WHERE id = ?').run(mode, id);
  }

  archive(id: string): void {
    this.db.prepare('UPDATE agents SET archived_at = ? WHERE id = ?').run(Date.now(), id);
  }

  /** On app start no session is live, so every agent is idle until its next message. */
  resetStatuses(): void {
    this.db.prepare("UPDATE agents SET status = 'idle' WHERE status <> 'idle'").run();
  }
}

export class MessageRepo {
  constructor(private readonly db: Db) {}

  list(agentId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE agent_id = ? ORDER BY created_at, rowid')
      .all(agentId) as MessageRow[];
    return rows.map(toMessage);
  }

  add(agentId: string, body: MessageBody): ChatMessage {
    const msg: ChatMessage = {
      id: randomUUID(),
      agentId,
      role: roleForBody(body),
      body,
      createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(msg.id, agentId, msg.role, JSON.stringify(body), msg.createdAt);
    return msg;
  }

  updateBody(id: string, body: MessageBody): void {
    this.db.prepare('UPDATE messages SET body_json = ? WHERE id = ?').run(JSON.stringify(body), id);
  }
}

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get(key: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) : undefined;
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
      )
      .run(key, JSON.stringify(value));
  }
}

export interface Repos {
  db: Db;
  rooms: RoomRepo;
  agents: AgentRepo;
  messages: MessageRepo;
  settings: SettingsRepo;
}

export function createRepos(db: Db): Repos {
  return {
    db,
    rooms: new RoomRepo(db),
    agents: new AgentRepo(db),
    messages: new MessageRepo(db),
    settings: new SettingsRepo(db),
  };
}
