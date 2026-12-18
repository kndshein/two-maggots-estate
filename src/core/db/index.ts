// The only module that runs SQL. Everything else goes through these repositories.

import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { backUp } from './backup';
import { alignDecember, decemberBlocked } from './december-harvest';
import { backfillPresence } from './presence-backfill';
import { normaliseIssueIds } from './issue-ids';
import { backfillThreads } from './threads-backfill';
import {
  IDLE_MS,
  JOIN_MS,
  TAIL_MS,
  dayOf,
  dayStart,
  deskTime,
  intersect,
  monthLines,
  stretches,
  union,
  subtract,
  type AgentRun,
  type DeskTime,
  type Span,
} from '../time/spans';
import type { Target, View } from '../time/person-time';
import type { TurnResult } from '../../shared/agent-events';
import { midnight } from '../../shared/days';
import type { LinearSource } from '../../shared/linear';
import {
  DEFAULT_PERMISSION_MODE,
  type AgentStatus,
  type EngineId,
  type ModelTokens,
  type PermissionMode,
  type TokenCounts,
} from '../../shared/agent-events';
import {
  roleForBody,
  type Agent,
  type ApprovalStep,
  type BusinessEntry,
  type ChatMessage,
  type ClientDay,
  type DayTime,
  type Delegation,
  type InFlightIssue,
  type IssueEntry,
  type IssueRef,
  type MessageBody,
  type QueuedArgs,
  type QueuedWork,
  type Room,
  type RoomDevConfig,
  type RoomKind,
  type RepoWorktree,
  type TokenReport,
  type TimeSource,
  type TokenTotals,
  type UatTimer,
  TOKEN_USE_KEEP_DAYS,
  issueKey,
  sameIssue,
  uatEnd,
} from '../../shared/models';
import {
  ANSWERED_KINDS,
  type AskKind,
  type AskPayload,
  type AskRow,
  type NewThreadLink,
  type ThreadLink,
  type ThreadLinkRole,
  type ThreadRow,
} from '../../shared/threads';
import type { IAskRepo, IThreadLinkRepo, IThreadRepo } from '../threads/types';

type Db = Database.Database;
type Statement = Database.Statement;

/**
 * Each statement prepared once, for repos read on every change: preparing
 * it again on each call was most of what reading one message cost.
 */
function statements(db: Db): (sql: string) => Statement {
  const made = new Map<string, Statement>();
  return (sql) => {
    let stmt = made.get(sql);
    if (!stmt) made.set(sql, (stmt = db.prepare(sql)));
    return stmt;
  };
}

const migrations = import.meta.glob('./migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Opens a database to look at only, as whichever version of the app left it. */
export function openToRead(file: string): Db {
  return new Database(file, { readonly: true });
}

/**
 * Opens (or creates) the app database and brings its schema up to date. A
 * database on disk is backed up beside it first where a migration asks.
 */
export function openDatabase(file: string): Db {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const inMemory = file === ':memory:' || file === '';
  try {
    migrate(db, inMemory ? {} : { backUp: (m) => backUp(db, file, m), dataDir: dirname(file) });
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * Runs a one-off change to stored data that SQL alone can't make, once per
 * database: recorded with the migrations, under `name`, in the same transaction.
 */
export function runOnce(db: Db, name: string, fn: () => void): boolean {
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(name)) return false;
    fn();
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, Date.now());
    return true;
  })();
}

/** Put this line in a migration that rebuilds a table. */
const FOREIGN_KEYS_OFF = '-- migrate: foreign keys off';
/** Put this line in a migration that reworks stored data: the database is backed up before it runs. */
const BACK_UP = '-- migrate: back up first';
/** Where a migration's step in code (STEPS) runs, in its transaction. */
const STEP = '-- migrate: step';

const THREADS_MIGRATION = '031_threads.sql';

/**
 * Changes to stored data that SQL alone can't make, each in its migration (at
 * its step line). `ready`, if any, is asked first, before the backup and the
 * migration's SQL: one that says why it can't run yet is skipped (onSkip), not
 * marked applied, and asked again next launch; the migrations after it go on,
 * so none may need what it does.
 */
interface Step {
  ready?: (db: Db, opts: MigrateOptions) => string | null;
  run: (db: Db, opts: MigrateOptions) => void;
}

const STEPS: Record<string, Step> = {
  [THREADS_MIGRATION]: {
    run: (db) => {
      normaliseIssueIds(db);
      backfillThreads(db);
    },
  },
  '032_desk_time.sql': { run: (db) => backfillPresence(db) },
  '034_december_harvest_ids.sql': {
    ready: (db, { dataDir }) => decemberBlocked(db, dataDir),
    run: (db, { dataDir }) => alignDecember(db, dataDir),
  },
  '037_rework_kept.sql': { run: (db) => new IssueTimeRepo(db).backfillLoggedDesk() },
};

/** Which majordomo error the person dismissed (its message id), in settings: ThreadPeers.dismissError. */
export const DISMISSED_ERROR_KEY = 'dismissedMajordomoError';

export interface MigrateOptions {
  /**
   * Backs the database up before a migration with the backup line, unless
   * it's new (nothing to lose). Throwing stops the migration: nothing runs.
   */
  backUp?: (migration: string) => void;
  /** A migration's step said why it can't run yet (STEPS). Default: a warning. */
  onSkip?: (migration: string, why: string) => void;
  /** The data folder, beside the database: where a step finds files the person put there (034's DECEMBER_FILE). */
  dataDir?: string;
}

export function migrate(db: Db, opts: MigrateOptions = {}): void {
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
    const step = STEPS[m.name];
    const why = step?.ready?.(db, opts);
    if (why) {
      (opts.onSkip ?? ((name, why) => console.warn(`Migration ${name} not run yet: ${why}`)))(m.name, why);
      continue;
    }
    if (m.sql.includes(BACK_UP) && applied.size > 0) opts.backUp?.(m.name);
    const [before, after] = m.sql.split(STEP);
    if (step && after === undefined) throw new Error(`Migration ${m.name} has no step line for its step.`);
    // A migration that rebuilds a table needs foreign keys off (SQLite can't
    // switch them inside a transaction), and is checked before it commits.
    const rebuild = m.sql.includes(FOREIGN_KEYS_OFF);
    const fkWas = db.pragma('foreign_keys', { simple: true }) as number;
    if (rebuild) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(before as string);
        if (after !== undefined) {
          step?.run(db, opts);
          db.exec(after);
        }
        if (rebuild && (db.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw new Error(`Migration ${m.name} broke a foreign key.`);
        }
        db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(m.name, Date.now());
      })();
    } finally {
      if (rebuild) db.pragma(`foreign_keys = ${fkWas ? 'ON' : 'OFF'}`);
    }
  }
}

interface RoomRow {
  id: string;
  name: string;
  kind: RoomKind;
  path: string;
  issue_limit: number | null;
  dev_command: string | null;
  dev_node: string | null;
  dev_port: number | null;
  linear_kind: LinearSource['kind'] | null;
  linear_id: string | null;
  created_at: number;
}

interface AgentRow {
  id: string;
  room_id: string | null;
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
  helper_for: string | null;
}

interface MessageRow {
  id: string;
  agent_id: string;
  role: ChatMessage['role'];
  body_json: string;
  created_at: number;
}

function toAgent(r: AgentRow, repoWorktrees: RepoWorktree[]): Agent {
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
    repoWorktrees,
    permissionMode: r.permission_mode,
    createdAt: r.created_at,
    archivedAt: r.archived_at,
    helperFor: r.helper_for,
  };
}

/** `text` for LIKE to match literally, with a backslash as its escape character. */
function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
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
      issueLimit: r.issue_limit,
      dev: { command: r.dev_command, node: r.dev_node, port: r.dev_port },
      linear: r.linear_kind && r.linear_id ? { kind: r.linear_kind, id: r.linear_id } : null,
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

  update(
    id: string,
    patch: {
      name?: string;
      repos?: string[];
      issueLimit?: number | null;
      dev?: Partial<RoomDevConfig>;
      linear?: LinearSource | null;
    },
  ): Room {
    this.db.transaction(() => {
      if (patch.linear !== undefined)
        this.db
          .prepare('UPDATE rooms SET linear_kind = ?, linear_id = ? WHERE id = ?')
          .run(patch.linear?.kind ?? null, patch.linear?.id ?? null, id);
      if (patch.name !== undefined)
        this.db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(patch.name, id);
      if (patch.issueLimit !== undefined)
        this.db.prepare('UPDATE rooms SET issue_limit = ? WHERE id = ?').run(patch.issueLimit, id);
      if (patch.dev?.command !== undefined)
        this.db.prepare('UPDATE rooms SET dev_command = ? WHERE id = ?').run(patch.dev.command, id);
      if (patch.dev?.node !== undefined)
        this.db.prepare('UPDATE rooms SET dev_node = ? WHERE id = ?').run(patch.dev.node, id);
      if (patch.dev?.port !== undefined)
        this.db.prepare('UPDATE rooms SET dev_port = ? WHERE id = ?').run(patch.dev.port, id);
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

  /**
   * Deletes the room with its agents, their transcripts and the work waiting
   * for it. Its threads stay, room id and all (threads.room_id has no foreign key):
   * what they were about still holds. Its crew thread goes: it offers only the
   * room's agents, who go with it; a task tied to it stays, in no thread (no time is
   * put on a crew thread, person-time.ts, and none is merged, so nothing else points at
   * it). Their asks elsewhere stay, closed, as what was asked: nobody is left to answer them.
   */
  remove(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM work_queue WHERE room_id = ?').run(id);
      this.db
        .prepare(
          `DELETE FROM issue_approvals WHERE decision_id IN
           (SELECT id FROM needs_you WHERE json_extract(payload_json, '$.settle.room.id') = ?)`,
        )
        .run(id);
      const crew = 'SELECT id FROM threads WHERE crew = 1 AND room_id = @id';
      const agents = 'SELECT id FROM agents WHERE room_id = @id';
      this.db
        .prepare(
          `DELETE FROM message_links WHERE thread_id IN (${crew})
             OR ask_id IN (SELECT id FROM needs_you WHERE thread_id IN (${crew}))
             OR message_id IN (SELECT id FROM messages WHERE agent_id IN (${agents}))`,
        )
        .run({ id });
      this.db.prepare(`DELETE FROM needs_you WHERE thread_id IN (${crew})`).run({ id });
      this.db.prepare(`UPDATE delegations SET thread_id = NULL WHERE thread_id IN (${crew})`).run({ id });
      this.db.prepare(`DELETE FROM threads WHERE id IN (${crew})`).run({ id });
      this.db
        .prepare(
          `UPDATE needs_you SET resolved_at = @now WHERE resolved_at IS NULL AND agent_id IN (${agents})`,
        )
        .run({ id, now: Date.now() });
      this.db.prepare(`DELETE FROM messages WHERE agent_id IN (${agents})`).run({ id });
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
    const worktrees = this.repoWorktreeRows();
    return (this.db.prepare(sql).all() as AgentRow[]).map((r) => toAgent(r, worktrees(r.id)));
  }

  get(id: string): Agent | undefined {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined;
    return row && toAgent(row, this.repoWorktreeRows(id)(id));
  }

  /** Agents' worktrees of attached repos, looked up by agent. */
  private repoWorktreeRows(agentId?: string): (id: string) => RepoWorktree[] {
    const rows = (
      agentId
        ? this.db
            .prepare('SELECT * FROM agent_repo_worktrees WHERE agent_id = ? ORDER BY repo_path')
            .all(agentId)
        : this.db.prepare('SELECT * FROM agent_repo_worktrees ORDER BY repo_path').all()
    ) as { agent_id: string; repo_path: string; path: string }[];
    return (id) => rows.filter((r) => r.agent_id === id).map((r) => ({ repo: r.repo_path, path: r.path }));
  }

  /** Records `worktrees`, after forgetting those of the repos in `forget`, all or nothing. */
  addRepoWorktrees(agentId: string, worktrees: RepoWorktree[], forget: string[] = []): void {
    const insert = this.db.prepare(
      'INSERT INTO agent_repo_worktrees (agent_id, repo_path, path) VALUES (?, ?, ?)',
    );
    this.db.transaction(() => {
      for (const repo of forget) this.removeRepoWorktree(agentId, repo);
      for (const w of worktrees) insert.run(agentId, w.repo, w.path);
    })();
  }

  removeRepoWorktree(agentId: string, repo: string): void {
    this.db
      .prepare('DELETE FROM agent_repo_worktrees WHERE agent_id = ? AND repo_path = ?')
      .run(agentId, repo);
  }

  create(input: {
    roomId: string | null;
    name: string;
    engine: EngineId;
    model?: string | null;
    role?: Agent['role'];
    permissionMode?: PermissionMode;
    helperFor?: string;
  }): Agent {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO agents (id, room_id, name, engine, model, role, permission_mode, status, created_at, helper_for) VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)",
      )
      .run(
        id,
        input.roomId,
        input.name,
        input.engine,
        input.model ?? null,
        input.role ?? 'worker',
        input.permissionMode ?? DEFAULT_PERMISSION_MODE,
        Date.now(),
        input.helperFor ? issueKey(input.helperFor) : null,
      );
    return this.get(id) as Agent;
  }

  setStatus(id: string, status: AgentStatus): void {
    this.db.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, id);
  }

  /** How far into its chat the majordomo has been told; from its start, for an agent not handed anything yet. */
  passedOn(id: string): PassedOn {
    const row = this.db.prepare('SELECT passed_on_json AS json FROM agents WHERE id = ?').get(id) as
      { json: string | null } | undefined;
    return row?.json ? (JSON.parse(row.json) as PassedOn) : { wrote: null, said: null, answered: [] };
  }

  setPassedOn(id: string, passedOn: PassedOn): void {
    this.db.prepare('UPDATE agents SET passed_on_json = ? WHERE id = ?').run(JSON.stringify(passedOn), id);
  }

  setSessionId(id: string, sessionId: string | null): void {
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
  private readonly sql: (sql: string) => Statement;

  constructor(private readonly db: Db) {
    this.sql = statements(db);
  }

  list(agentId: string): ChatMessage[] {
    const rows = this.sql('SELECT * FROM messages WHERE agent_id = ? ORDER BY created_at, rowid').all(
      agentId,
    ) as MessageRow[];
    return rows.map(toMessage);
  }

  /**
   * Everything since the agent's last turn that ended: the turn it's on, also as
   * that one's turn_end event comes (stored after it). `ended`: its end is stored
   * already, so the turn is the one before that.
   */
  thisTurn(agentId: string, ended = false): ChatMessage[] {
    const rows = this.sql(
      `SELECT * FROM messages WHERE agent_id = @agentId AND rowid > COALESCE((
           SELECT rowid FROM messages WHERE agent_id = @agentId
             AND json_extract(body_json, '$.type') = 'turn_end'
           ORDER BY rowid DESC LIMIT 1 OFFSET @skip), 0)
         ORDER BY rowid`,
    ).all({ agentId, skip: ended ? 1 : 0 }) as MessageRow[];
    return rows.map(toMessage);
  }

  get(id: string): ChatMessage | undefined {
    const row = this.sql('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row && toMessage(row);
  }

  /** These messages, in no set order: one read for many (a thread's). Ids not stored are left out. */
  getMany(ids: readonly string[]): ChatMessage[] {
    if (!ids.length) return [];
    return (
      this.sql('SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?))').all(
        JSON.stringify(ids),
      ) as MessageRow[]
    ).map(toMessage);
  }

  /**
   * Newest first: up to `limit` of an agent's messages, or of every agent's
   * with no `agentId`, before the message `before` (in the order list gives),
   * holding each of `text` in their stored JSON, in any case for ASCII letters.
   */
  newest(opts: { agentId?: string; before?: string; text?: string[]; limit: number }): ChatMessage[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(opts.agentId);
    }
    for (const text of opts.text ?? []) {
      where.push("body_json LIKE ? ESCAPE '\\'");
      // Encoded as it's stored, so quotes, backslashes and line breaks match.
      params.push(`%${likeEscape(JSON.stringify(text).slice(1, -1))}%`);
    }
    if (opts.before !== undefined) {
      where.push('(created_at, rowid) < (SELECT created_at, rowid FROM messages WHERE id = ?)');
      params.push(opts.before);
    }
    const rows = this.sql(
      `SELECT * FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, opts.limit) as MessageRow[];
    return rows.map(toMessage);
  }

  /**
   * An agent's latest message of a kind, without loading its chat. `roomId`:
   * only a reply about that room (the majordomo's tell_papa messages).
   * `outcome`: a reply, an error, or a turn's end. `seq`
   * grows with each message stored, so it orders two within one millisecond.
   */
  latest(
    agentId: string,
    kind: 'reply' | 'said' | 'sent' | 'fromPerson' | 'outcome',
    roomId?: string,
  ): (ChatMessage & { seq: number }) | undefined {
    const type = "json_extract(body_json, '$.type')";
    const which = {
      reply: `${type} = 'assistant'`,
      said: `${type} IN ('user', 'assistant')`,
      sent: `${type} = 'user'`,
      fromPerson: `${type} = 'user' AND COALESCE(json_extract(body_json, '$.from'), '') = ''`,
      outcome: `${type} IN ('assistant', 'error', 'turn_end')`,
    }[kind];
    const room = roomId === undefined ? '' : " AND json_extract(body_json, '$.roomId') = ?";
    const row = this.sql(
      `SELECT rowid AS seq, * FROM messages WHERE agent_id = ? AND ${which}${room} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(agentId, ...(roomId === undefined ? [] : [roomId])) as (MessageRow & { seq: number }) | undefined;
    return row && { ...toMessage(row), seq: row.seq };
  }

  /** Where a message stands among all stored (`latest`'s seq); 0 for none. */
  seq(id: string | null): number {
    const row = this.sql('SELECT rowid AS seq FROM messages WHERE id = ?').get(id) as
      { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** The agent's last turn to end: how, and its seq (see latest). */
  lastTurnEnd(agentId: string): { result: TurnResult; seq: number } | undefined {
    return this.sql(
      `SELECT json_extract(body_json, '$.result') AS result, rowid AS seq FROM messages
         WHERE agent_id = ? AND json_extract(body_json, '$.type') = 'turn_end' ORDER BY rowid DESC LIMIT 1`,
    ).get(agentId) as { result: TurnResult; seq: number } | undefined;
  }

  /** What the person wrote to the agent after the message with this seq. */
  fromPersonAfter(agentId: string, seq: number): Array<{ id: string; text: string }> {
    return this.sql(
      `SELECT id, json_extract(body_json, '$.text') AS text FROM messages
         WHERE agent_id = @agentId AND json_extract(body_json, '$.type') = 'user'
           AND COALESCE(json_extract(body_json, '$.from'), '') = ''
           AND rowid > @seq
         ORDER BY rowid`,
    ).all({ agentId, seq }) as Array<{ id: string; text: string }>;
  }

  /** Whether the message was the last its agent had been sent by then, by anyone: what it was on. */
  lastSentBy(id: string, at: number): boolean {
    const row = this.sql(
      `SELECT 1 FROM messages m WHERE m.id = ? AND NOT EXISTS (
           SELECT 1 FROM messages x WHERE x.agent_id = m.agent_id AND x.rowid > m.rowid
             AND x.created_at >= m.created_at AND x.created_at <= ? AND json_extract(x.body_json, '$.type') = 'user')`,
    ).get(id, at);
    return row !== undefined;
  }

  add(agentId: string, body: MessageBody): ChatMessage {
    const msg: ChatMessage = {
      id: randomUUID(),
      agentId,
      role: roleForBody(body),
      body,
      createdAt: Date.now(),
    };
    this.sql('INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)').run(
      msg.id,
      agentId,
      msg.role,
      JSON.stringify(body),
      msg.createdAt,
    );
    return msg;
  }

  updateBody(id: string, body: MessageBody): void {
    this.sql('UPDATE messages SET role = ?, body_json = ? WHERE id = ?').run(
      roleForBody(body),
      JSON.stringify(body),
      id,
    );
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

interface DelegationRow {
  id: string;
  lead_agent_id: string;
  worker_agent_id: string;
  goal_id: string;
  task: string;
  status: Delegation['status'];
  result_text: string | null;
  created_at: number;
  finished_at: number | null;
  phase: Delegation['phase'];
  plan_group: string | null;
  issue_json: string | null;
  draft: string | null;
  thread_id: string | null;
  reported_at: number | null;
  released_at: number | null;
  resume_at: number | null;
}

// Only queued work with no issue keeps a thread: one with an issue is found by its issue.
const queued = (args: QueuedArgs) => ({ args, threadId: args.issue ? null : (args.threadId ?? null) });

function parseIssue(json: string | null): IssueRef | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as IssueRef;
  } catch {
    return null;
  }
}

function toDelegation(r: DelegationRow): Delegation & { goalId: string } {
  return {
    id: r.id,
    leadAgentId: r.lead_agent_id,
    workerAgentId: r.worker_agent_id,
    goalId: r.goal_id,
    task: r.task,
    status: r.status,
    phase: r.phase,
    planGroup: r.plan_group,
    issue: parseIssue(r.issue_json),
    draft: r.draft,
    threadId: r.thread_id,
    resultText: r.result_text,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    reportedAt: r.reported_at,
    releasedAt: r.released_at,
    resumeAt: r.resume_at,
  };
}

/** The issue with its id as issueKey has it: every stored issue id is, so one SQL compare finds it. */
const keyIssue = (issue: IssueRef): IssueRef => ({ ...issue, id: issueKey(issue.id) });

export class DelegationRepo {
  constructor(private readonly db: Db) {}

  create(input: {
    leadAgentId: string;
    workerAgentId: string;
    goalId: string;
    task: string;
    phase?: Delegation['phase'];
    planGroup?: string;
    issue?: IssueRef;
    /** Only for a plan with no issue. */
    draft?: string;
    /** The thread the majordomo named for a task with no issue; one with an issue is in its issue's. */
    threadId?: string;
  }): Delegation {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO delegations (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at, phase, plan_group, issue_json, draft, thread_id) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.leadAgentId,
        input.workerAgentId,
        input.goalId,
        input.task,
        Date.now(),
        input.phase ?? 'work',
        input.planGroup ?? null,
        input.issue ? JSON.stringify(keyIssue(input.issue)) : null,
        input.issue ? null : (input.draft ?? null),
        input.issue ? null : (input.threadId ?? null),
      );
    return this.get(id) as Delegation;
  }

  get(id: string): (Delegation & { goalId: string }) | undefined {
    const row = this.db.prepare('SELECT * FROM delegations WHERE id = ?').get(id) as
      DelegationRow | undefined;
    return row && toDelegation(row);
  }

  /**
   * The latest plan on the issue by an agent of the room, archived ones too: the
   * plan the person chose from for work on it, whoever planned it.
   */
  latestPlan(issueId: string, roomId: string): (Delegation & { goalId: string }) | undefined {
    const row = this.db
      .prepare(
        `SELECT d.* FROM delegations d JOIN agents a ON a.id = d.worker_agent_id
         WHERE d.phase = 'plan' AND json_extract(d.issue_json, '$.id') = ? AND a.room_id = ?
         ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1`,
      )
      .get(issueKey(issueId), roomId) as DelegationRow | undefined;
    return row && toDelegation(row);
  }

  /**
   * By issue, the room it was last handed out to (failed hand-outs aside), in
   * flight or not: where its work happened, after it's done or released too.
   */
  lastRooms(): Map<string, string | null> {
    const rows = this.db
      .prepare(
        `SELECT issue_id, room_id FROM (
           SELECT json_extract(d.issue_json, '$.id') AS issue_id, a.room_id,
             ROW_NUMBER() OVER (PARTITION BY json_extract(d.issue_json, '$.id') ORDER BY d.created_at DESC, d.rowid DESC) AS n
           FROM delegations d JOIN agents a ON a.id = d.worker_agent_id
           WHERE d.status <> 'failed' AND d.issue_json IS NOT NULL)
         WHERE n = 1`,
      )
      .all() as Array<{ issue_id: string; room_id: string | null }>;
    return new Map(rows.map((r) => [r.issue_id, r.room_id]));
  }

  /** Newest first. */
  list(
    filter: { workerAgentId?: string; goalId?: string; status?: Delegation['status'] } = {},
  ): Array<Delegation & { goalId: string }> {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.workerAgentId) {
      where.push('worker_agent_id = ?');
      args.push(filter.workerAgentId);
    }
    if (filter.goalId) {
      where.push('goal_id = ?');
      args.push(filter.goalId);
    }
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    const sql = `SELECT * FROM delegations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC`;
    return (this.db.prepare(sql).all(...args) as DelegationRow[]).map(toDelegation);
  }

  /** Ends every running delegation. Returns how many. */
  finishAllRunning(status: Exclude<Delegation['status'], 'running'>, resultText: string): number {
    return this.db
      .prepare("UPDATE delegations SET status = ?, result_text = ?, finished_at = ? WHERE status = 'running'")
      .run(status, resultText, Date.now()).changes;
  }

  /** Their answers reached the majordomo. */
  markReported(ids: string[], at: number): void {
    const stmt = this.db.prepare(
      'UPDATE delegations SET reported_at = ? WHERE id = ? AND reported_at IS NULL',
    );
    for (const id of ids) stmt.run(at, id);
  }

  /** Delegations asked together as one plan. */
  group(planGroup: string): Array<Delegation & { goalId: string }> {
    return (
      this.db
        .prepare('SELECT * FROM delegations WHERE plan_group = ? ORDER BY created_at, rowid')
        .all(planGroup) as DelegationRow[]
    ).map(toDelegation);
  }

  /**
   * Issues in flight, oldest first, in one room or all. An issue is in flight
   * from its first hand-out (to plan or work) after it was last done (an issue
   * entry) or released ("Stop counting"), in the room its latest hand-out went
   * to. A plan with no issue counts the same way under its draft, until it gets
   * an issue or is released (both clear the draft). Hand-outs that failed and
   * work without an issue never count.
   */
  issuesInFlight(roomId?: string): InFlightIssue[] {
    const rows = this.db
      .prepare(
        `WITH handed AS (
           SELECT d.id, d.worker_agent_id, d.issue_json, d.draft, d.task, d.phase, d.created_at, d.rowid AS rid,
             json_extract(d.issue_json, '$.id') AS issue_id,
             COALESCE(json_extract(d.issue_json, '$.id'), 'draft:' || d.draft) AS key
           FROM delegations d
           WHERE d.status <> 'failed'
         ),
         live AS (
           SELECT * FROM handed h
           WHERE h.key IS NOT NULL
             AND h.created_at > COALESCE((SELECT MAX(e.completed_at) FROM issue_entries e WHERE e.issue_id = h.issue_id), -1)
             AND h.created_at > COALESCE((SELECT i.released_at FROM issues i WHERE i.id = h.issue_id), -1)
         ),
         ranked AS (
           SELECT l.*,
             ROW_NUMBER() OVER (PARTITION BY l.key ORDER BY l.created_at DESC, l.rid DESC) AS n,
             FIRST_VALUE(l.task) OVER (PARTITION BY l.key ORDER BY l.created_at, l.rid) AS first_task,
             MIN(l.created_at) OVER (PARTITION BY l.key) AS since,
             MAX(l.phase = 'work') OVER (PARTITION BY l.key) AS worked
           FROM live l
         )
         SELECT r.id, r.worker_agent_id, r.issue_json, r.draft, r.first_task, r.since, r.worked, a.room_id,
           (SELECT t.thread_id FROM delegations t WHERE r.issue_json IS NULL AND t.draft = r.draft
              AND t.thread_id IS NOT NULL ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS thread_id
         FROM ranked r JOIN agents a ON a.id = r.worker_agent_id
         WHERE r.n = 1 AND a.room_id IS NOT NULL AND (@room IS NULL OR a.room_id = @room)
         ORDER BY r.since, r.id`,
      )
      .all({ room: roomId ?? null }) as Array<{
      id: string;
      worker_agent_id: string;
      issue_json: string | null;
      draft: string | null;
      first_task: string;
      since: number;
      worked: number;
      room_id: string;
      thread_id: string | null;
    }>;
    return rows.flatMap((r) => {
      const issue = parseIssue(r.issue_json);
      if (!issue && !r.draft) return [];
      return [
        {
          issue,
          draft: issue ? null : r.draft,
          task: r.first_task,
          worked: r.worked === 1,
          roomId: r.room_id,
          delegationId: r.id,
          workerAgentId: r.worker_agent_id,
          since: r.since,
          threadId: issue ? null : r.thread_id,
        },
      ];
    });
  }

  /**
   * Whether the agent's last `inARow` tasks all failed (errors, not cancels,
   * interrupts or usage-limit pauses) with no turn of its that succeeded in
   * between or since: the person should look before it gets more. Tasks the
   * person let go of (releaseFailed) don't count.
   */
  blocked(agentId: string, inARow: number): boolean {
    const recent = this.db
      .prepare(
        `SELECT status, COALESCE(finished_at, created_at) AS at FROM delegations
         WHERE worker_agent_id = ? AND released_at IS NULL
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(agentId, inARow) as Array<{ status: Delegation['status']; at: number }>;
    if (recent.length < inARow || recent.some((d) => d.status !== 'failed')) return false;
    // Its turns are kept as messages: one that succeeded after the first of
    // these ended (the person's, in its chat, say) breaks the run.
    const since = Math.min(...recent.map((d) => d.at));
    const ok = this.db
      .prepare(
        `SELECT 1 FROM messages WHERE agent_id = ? AND created_at >= ?
           AND json_extract(body_json, '$.type') = 'turn_end' AND json_extract(body_json, '$.result') = 'success'
         LIMIT 1`,
      )
      .get(agentId, since);
    return !ok;
  }

  /** Lets go of the agent's failed tasks: they stop keeping it from new ones. Returns how many. */
  releaseFailed(agentId: string, at: number): number {
    return this.db
      .prepare(
        "UPDATE delegations SET released_at = ? WHERE worker_agent_id = ? AND status = 'failed' AND released_at IS NULL",
      )
      .run(at, agentId).changes;
  }

  /** A plan with no issue gets one: from its hand-out on, it counts as that issue. */
  giveIssue(draft: string, issue: IssueRef): void {
    this.db
      .prepare('UPDATE delegations SET issue_json = ?, draft = NULL WHERE draft = ?')
      .run(JSON.stringify(keyIssue(issue)), draft);
  }

  /** "Stop counting" a plan with no issue: it never counts again. */
  releaseDraft(draft: string): void {
    this.db.prepare('UPDATE delegations SET draft = NULL WHERE draft = ?').run(draft);
  }

  /** Ends a running task; a paused one (status 'paused') carries on at `resumeAt`. */
  finish(
    id: string,
    status: Exclude<Delegation['status'], 'running'>,
    resultText: string | null,
    resumeAt: number | null = null,
  ): void {
    this.db
      .prepare(
        "UPDATE delegations SET status = ?, result_text = ?, finished_at = ?, resume_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(status, resultText, Date.now(), status === 'paused' ? resumeAt : null, id);
  }

  /** Paused tasks, the longest paused first. */
  paused(): Array<Delegation & { goalId: string }> {
    return (
      this.db
        .prepare("SELECT * FROM delegations WHERE status = 'paused' ORDER BY finished_at, rowid")
        .all() as DelegationRow[]
    ).map(toDelegation);
  }

  /** A paused task carries on later than it was to. */
  postpone(id: string, resumeAt: number): void {
    this.db
      .prepare("UPDATE delegations SET resume_at = ? WHERE id = ? AND status = 'paused'")
      .run(resumeAt, id);
  }

  /**
   * A paused task carries on: running again, with its report still to come.
   * Returns whether it was paused (it may have been cancelled meanwhile).
   */
  resume(id: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE delegations SET status = 'running', finished_at = NULL, resume_at = NULL, reported_at = NULL WHERE id = ? AND status = 'paused'",
        )
        .run(id).changes > 0
    );
  }

  /** Ends a paused task without it carrying on (cancelled, say). */
  endPaused(id: string, status: Exclude<Delegation['status'], 'running' | 'paused'>): void {
    this.db
      .prepare(
        "UPDATE delegations SET status = ?, finished_at = ?, resume_at = NULL WHERE id = ? AND status = 'paused'",
      )
      .run(status, Date.now(), id);
  }

  /** The final answer of a task reported before its agent finished (at a background check). */
  setResult(id: string, resultText: string | null): void {
    this.db.prepare('UPDATE delegations SET result_text = ? WHERE id = ?').run(resultText, id);
  }
}

interface IssueRow {
  id: string;
  title: string;
  url: string;
  waiting_since: number | null;
  project: string | null;
  project_at: number | null;
}

interface EntryRow {
  id: string;
  issue_id: string;
  completed_at: number;
  days_json: string;
  sent_at: number | null;
  held: 0 | 1;
}

const toIssue = (r: IssueRow) => ({
  id: r.id,
  title: r.title,
  url: r.url,
  waitingSince: r.waiting_since,
  project: r.project,
});

const toEntry = (r: EntryRow): IssueEntry => ({
  id: r.id,
  issueId: r.issue_id,
  completedAt: r.completed_at,
  days: JSON.parse(r.days_json) as DayTime[],
  sentAt: r.sent_at,
  held: r.held === 1,
});

interface AwayRow {
  id: string;
  start_at: number;
  end_at: number;
  answered_at: number | null;
  uat_answered_at: number | null;
  uat_cut_json: string | null;
  desk_undone_json: string | null;
}

/** What spans.ts deskTime takes. */
export interface DeskInputs {
  runs: AgentRun[];
  handsOn: Span[];
  present: Span[];
}

/** An agent's activity row (rows from before ME-153 have no source; the person's of those are exact). */
const RUN = "(source = 'agent' OR (source IS NULL AND exact = 0))";

/**
 * Desk time a logged issue's agents billed after it was logged, more or less
 * (reworkDesk): agents' minutes, so source 'agent', on one day (start_at, its
 * midnight). end_at is the key of the change that billed it (TimeKeeper's
 * bill): a time away's start, the first of held time that went loose, where
 * an input's counted minutes start, or a server wait's start. A time away's
 * own (OWN_DESK_REWORK) is how it knows its rework is logged (deskOpen);
 * drift some change left unbilled is billed under the next one's key.
 */
const DESK_REWORK = "(kind = 'manual' AND source = 'agent')";
/** DESK_REWORK the issue's own runs billed: not given up for another's that an invoiced entry kept (settle). */
const OWN_DESK_REWORK = `(${DESK_REWORK} AND instead_of IS NULL)`;

/** One change's desk rework on an issue: its day's midnight and the change's key (reworkDesk). */
interface DeskGroup {
  issueId: string;
  at: number;
  key: number;
}

/** Splits `total` over `weights` in proportion, in whole ms that add up to it. */
function shares(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((t, w) => t + w, 0);
  let cum = 0;
  return weights.map((w) => {
    const from = Math.round((total * cum) / sum);
    cum += w;
    return Math.round((total * cum) / sum) - from;
  });
}

type Rebill = <T>(from: number, change: () => T) => T;

/**
 * TimeKeeper.rebill, per database: repos are made anywhere (ThreadRepo makes
 * its own PersonTimeRepo), and held time made loose (rule 7) changes what
 * logged runs bill, whoever loosens it.
 */
const rebillers = new WeakMap<Db, Rebill>();

/** Runs `change` to the person's time from `from` on, billed on logged runs as it changes their desk time (rebillWith), once anything does. */
export function rebilled<T>(db: Db, from: number, change: () => T): T {
  const rebill = rebillers.get(db);
  return rebill ? rebill(from, change) : change();
}

/** Has `rebill` bill logged runs' desk time as the person's time changes. Returns how to stop. */
export function rebillWith(db: Db, rebill: Rebill): () => void {
  rebillers.set(db, rebill);
  return () => {
    if (rebillers.get(db) === rebill) rebillers.delete(db);
  };
}

type ActivityRow = { source: TimeSource | null; start_at: number; end_at: number; exact: 0 | 1 };

export interface OpenTime {
  spans: Array<[number, number]>;
  exactSpans: Array<[number, number]>;
  uatSpans: Span[];
  awaySpans: Array<[number, number]>;
  adjustMs: number;
  /** Desk time its logged runs billed since (reworkDesk), per local day, in ms. */
  deskDays: Map<string, number>;
}

export interface AllActivity {
  spans: Array<[number, number]>;
  exactSpans: Array<[number, number]>;
}

function byIssue<R extends { issue_id: string }>(rows: readonly R[]): Map<string, R[]> {
  const of = new Map<string, R[]>();
  for (const r of rows) {
    const list = of.get(r.issue_id);
    if (list) list.push(r);
    else of.set(r.issue_id, [r]);
  }
  return of;
}

/**
 * Activity rows as the time rules take them: `spans`, which join across short
 * gaps, and `exactSpans`, which join nothing (the person's own time: in the
 * app, on the UAT timer, or away and counted). `uatSpans` and `awaySpans` are
 * what those two come to on their own.
 */
function bySource(rows: readonly ActivityRow[]) {
  const span = (r: ActivityRow): [number, number] => [r.start_at, r.end_at];
  const exact = (r: ActivityRow) => r.exact === 1 || r.source === 'away';
  const uat = rows.filter((r) => r.source === 'uat');
  return {
    spans: rows.filter((r) => !exact(r)).map(span),
    exactSpans: rows.filter(exact).map(span),
    // Rows from before they were exact still join.
    uatSpans: stretches(uat.filter((r) => !exact(r)).map(span), uat.filter(exact).map(span)),
    awaySpans: rows.filter((r) => r.source === 'away').map(span),
  };
}

type TimeRow = ActivityRow & { issue_id: string; kind: string; adjust_ms: number };

/** The time in these rows of an issue (open, or an entry's). */
function timeOf(r: readonly TimeRow[]): OpenTime {
  const desk = (x: TimeRow) => x.kind === 'manual' && x.source === 'agent';
  const deskDays = new Map<string, number>();
  for (const x of r.filter(desk))
    deskDays.set(dayOf(x.start_at), (deskDays.get(dayOf(x.start_at)) ?? 0) + x.adjust_ms);
  return {
    ...bySource(r.filter((x) => x.kind === 'activity')),
    adjustMs: r.reduce((t, x) => t + (x.kind === 'manual' && !desk(x) ? x.adjust_ms : 0), 0),
    deskDays,
  };
}

/** A time the person was away from the app (ME-152). */
export interface AwayRecord {
  id: string;
  startAt: number;
  endAt: number;
  answeredAt: number | null;
  /** When the person said whether the UAT timer's time in it was testing; null: not yet. */
  uatAnsweredAt: number | null;
  /** What their answer took off the UAT timer, for Undo; null: nothing. */
  uatCut: UatCut | null;
  /** Desk time Undo of "At my desk" took off it, that no answer since has counted (TimeKeeper.answering). */
  deskUndone: Span[];
}

/** UAT time an answer to a time away took off (it wasn't testing), and the run it stopped, if it did. */
export interface UatCut {
  issueId: string;
  spans: Span[];
  timer: Pick<UatTimer, 'startedAt' | 'lastSeenAt'> | null;
}

const toAway = (r: AwayRow): AwayRecord => ({
  id: r.id,
  startAt: r.start_at,
  endAt: r.end_at,
  answeredAt: r.answered_at,
  uatAnsweredAt: r.uat_answered_at,
  uatCut: r.uat_cut_json ? (JSON.parse(r.uat_cut_json) as UatCut) : null,
  deskUndone: r.desk_undone_json ? (JSON.parse(r.desk_undone_json) as Span[]) : [],
});

/** An issue the app keeps time for. */
export type KnownIssue = IssueRef & { waitingSince: number | null; project: string | null };

/** When the issue's latest Done still held (complete's `waits`) was: null if none is. */
const heldAt = (issue: string) =>
  `(SELECT MAX(e.completed_at) FROM issue_entries e WHERE e.issue_id = ${issue} AND e.held = 1)`;

/**
 * The open issue_time row (unqualified) is after `at`, the issue's latest Done
 * still held (heldAt), or there's none. What's before it, and its desk rework,
 * goes on that one as it logs (assign), so no new Done takes it.
 */
const afterHeld = (at: string) =>
  `(${at} IS NULL OR (NOT ${DESK_REWORK} AND (start_at >= ${at} OR (kind = 'activity' AND end_at > ${at}))))`;

/**
 * An issue with time not logged yet, or waiting on the person. Its open desk
 * rework counts only if it makes a line to log (openRework): changes that net
 * to nothing leave nothing to do. Time a Done still held takes isn't open (afterHeld).
 */
const OPEN_ISSUE = `waiting_since IS NOT NULL OR EXISTS (SELECT 1 FROM issue_time t WHERE t.issue_id = issues.id AND t.entry_id IS NULL AND NOT ${DESK_REWORK} AND ${afterHeld(heldAt('issues.id'))}) OR id IN (SELECT value FROM json_each(?))`;

/** Time per Linear issue. Rows with no entry are the time not yet logged. */
/** Every issue id given is taken as issueKey has it, the form issues are kept in: "me-4 " finds ME-4's time. */
export class IssueTimeRepo {
  constructor(private readonly db: Db) {}

  /** Desk rework groups to settle once settledOnce's change is made; null: settled as each changes. */
  private unsettled: Map<string, DeskGroup> | null = null;

  /**
   * Makes `change` (desk rework in steps), then settles what it reworked
   * once, from where it stands: a step's settling would take an in-between
   * state as final (time put back moved onto a kept entry, say, that a later
   * step takes off again).
   */
  settledOnce<T>(change: () => T): T {
    if (this.unsettled) return change();
    return this.db.transaction(() => {
      const groups = (this.unsettled = new Map());
      try {
        const out = change();
        for (const g of groups.values()) this.settle(g);
        return out;
      } finally {
        this.unsettled = null;
      }
    })();
  }

  /** The title can change in Linear after the issue is first seen. */
  upsertIssue(issue: IssueRef): void {
    this.db
      .prepare(
        'INSERT INTO issues (id, title, url) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, url = excluded.url',
      )
      .run(issueKey(issue.id), issue.title, issue.url);
  }

  issue(id: string): KnownIssue | undefined {
    const key = issueKey(id);
    return this.issues([key]).get(key);
  }

  /** Those of these issues the app keeps, in one query. */
  issues(ids: readonly string[]): Map<string, KnownIssue> {
    ids = ids.map(issueKey);
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare('SELECT * FROM issues WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as IssueRow[];
    return new Map(rows.map((r) => [r.id, toIssue(r)]));
  }

  /** Issues with time not yet logged, or waiting on the person. */
  openIssues(): KnownIssue[] {
    return (
      this.db
        .prepare(`SELECT * FROM issues WHERE ${OPEN_ISSUE} ORDER BY id`)
        .all(JSON.stringify(this.openRework())) as IssueRow[]
    ).map(toIssue);
  }

  /** Issues whose open desk rework makes a line to log (monthLines): what nets to nothing in a month makes none. */
  private openRework(): string[] {
    const rows = this.db
      .prepare(
        `SELECT issue_id, start_at, adjust_ms FROM issue_time WHERE ${DESK_REWORK} AND entry_id IS NULL
           AND ${heldAt('issue_time.issue_id')} IS NULL`,
      )
      .all() as Array<{ issue_id: string; start_at: number; adjust_ms: number }>;
    const days = new Map<string, Map<string, number>>();
    for (const r of rows) {
      const of = days.get(r.issue_id) ?? new Map<string, number>();
      of.set(dayOf(r.start_at), (of.get(dayOf(r.start_at)) ?? 0) + r.adjust_ms);
      days.set(r.issue_id, of);
    }
    return [...days].filter(([, d]) => monthLines(d, 0).length).map(([id]) => id);
  }

  /**
   * Whether the person's time can go on the issue without being rework: it's
   * kept, and not done (logged, with nothing open on it since). UAT time from
   * before it was done is held for a time away's answer (complete), not work
   * since: it doesn't make it take time. Nor does any from before a Done still
   * held: that entry takes it when it logs (fold).
   */
  takesTime(id: string): boolean {
    id = issueKey(id);
    if (!this.issue(id)) return false;
    const done = this.lastCompletedAt(id);
    if (done === null) return true;
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM issues WHERE id = ? AND (waiting_since IS NOT NULL OR EXISTS (SELECT 1 FROM issue_time t
             WHERE t.issue_id = issues.id AND t.entry_id IS NULL AND NOT ${DESK_REWORK}
               AND NOT (t.source = 'uat' AND t.end_at <= :done) AND ${afterHeld(heldAt('issues.id'))}))`,
        )
        .get(id, { done }),
    );
  }

  /**
   * Linear told these issues' projects at `at` (null: it's in none). Only issues
   * the app keeps are saved; the window's word is never taken for one.
   */
  setProjects(list: ReadonlyArray<{ id: string; project: string | null }>, at: number): void {
    const stmt = this.db.prepare('UPDATE issues SET project = ?, project_at = ? WHERE id = ?');
    this.db.transaction(() => {
      for (const i of list) stmt.run(i.project, at, issueKey(i.id));
    })();
  }

  /** Of these issues the app keeps, those whose project Linear hasn't told since `before` (or ever), oldest told first. */
  projectsDue(ids: readonly string[], before: number): string[] {
    ids = ids.map(issueKey);
    if (!ids.length) return [];
    return (
      this.db
        .prepare(
          `SELECT id FROM issues WHERE id IN (SELECT value FROM json_each(?)) AND (project_at IS NULL OR project_at < ?)
           ORDER BY project_at NULLS FIRST, id`,
        )
        .all(JSON.stringify(ids), before) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /** When each of these issues' time was last logged: of those with an entry. */
  loggedAt(ids: readonly string[]): Map<string, number> {
    ids = ids.map(issueKey);
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare(
        'SELECT issue_id, MAX(completed_at) AS at FROM issue_entries WHERE issue_id IN (SELECT value FROM json_each(?)) GROUP BY issue_id',
      )
      .all(JSON.stringify(ids)) as Array<{ issue_id: string; at: number }>;
    return new Map(rows.map((r) => [r.issue_id, r.at]));
  }

  setWaiting(id: string, since: number | null): void {
    id = issueKey(id);
    this.db.prepare('UPDATE issues SET waiting_since = ? WHERE id = ?').run(since, id);
  }

  /**
   * An agent's work; joined onto the latest row of agents' when close enough.
   * `waitingAgent`: that agent only waited then, in rows of its own, which may
   * have to come off again (removeWaiting).
   */
  addAgentTime(issueId: string, start: number, end: number, waitingAgent: string | null = null): void {
    issueId = issueKey(issueId);
    const last = this.db
      .prepare(
        "SELECT id, start_at, end_at FROM issue_time WHERE issue_id = ? AND kind = 'activity' AND source = 'agent' AND waiting_agent IS ? AND entry_id IS NULL ORDER BY id DESC LIMIT 1",
      )
      .get(issueId, waitingAgent) as { id: number; start_at: number; end_at: number } | undefined;
    if (last && start >= last.start_at && start - last.end_at <= JOIN_MS) {
      if (end > last.end_at)
        this.db.prepare('UPDATE issue_time SET end_at = ? WHERE id = ?').run(end, last.id);
      return;
    }
    this.insertAgentTime(issueId, start, Math.max(start, end), waitingAgent);
  }

  private insertAgentTime(issueId: string, start: number, end: number, waitingAgent: string | null): void {
    this.db
      .prepare(
        "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, waiting_agent) VALUES (?, 'activity', ?, ?, 'agent', ?)",
      )
      .run(issueId, start, end, waitingAgent);
  }

  /** Takes `spans` off the agent's waiting time, on any issue: it waited on nothing but a server then. Logged time stays. */
  removeWaiting(agentId: string, spans: ReadonlyArray<readonly [number, number]>): void {
    const rows = this.db.prepare(
      'SELECT id, issue_id, start_at, end_at FROM issue_time WHERE waiting_agent = ? AND entry_id IS NULL AND end_at >= ?',
    );
    const del = this.db.prepare('DELETE FROM issue_time WHERE id = ?');
    this.db.transaction(() => {
      if (!spans.length) return;
      const from = Math.min(...spans.map(([s]) => s));
      for (const r of rows.all(agentId, from) as Array<{
        id: number;
        issue_id: string;
        start_at: number;
        end_at: number;
      }>) {
        const left = subtract([[r.start_at, r.end_at]], spans);
        if (left.length === 1 && left[0]![0] === r.start_at && left[0]![1] === r.end_at) continue;
        del.run(r.id);
        for (const [s, e] of left) this.insertAgentTime(r.issue_id, s, e, agentId);
      }
    })();
  }

  /** Agents with waiting time on the issue not logged yet: servers may be among what they waited on. */
  waitedOn(issueId: string): string[] {
    issueId = issueKey(issueId);
    return (
      this.db
        .prepare(
          'SELECT DISTINCT waiting_agent AS id FROM issue_time WHERE issue_id = ? AND waiting_agent IS NOT NULL AND entry_id IS NULL',
        )
        .all(issueId) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /**
   * The person's own time on the issue, in the app or on the UAT timer, exactly
   * these spans: a span joins the one before only where they touch. An empty
   * span (a moment) counts nothing, but shows they were on it then, and opens it.
   */
  addPersonTime(
    issueId: string,
    spans: ReadonlyArray<readonly [number, number]>,
    source: 'person' | 'uat' = 'person',
  ): void {
    issueId = issueKey(issueId);
    const touching = this.db.prepare(
      "SELECT id FROM issue_time WHERE issue_id = ? AND kind = 'activity' AND source = ? AND exact = 1 AND entry_id IS NULL AND start_at <= ? AND end_at >= ? ORDER BY id DESC LIMIT 1",
    );
    const extend = this.db.prepare('UPDATE issue_time SET end_at = MAX(end_at, ?) WHERE id = ?');
    const insert = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, exact) VALUES (?, 'activity', ?, ?, ?, 1)",
    );
    this.db.transaction(() => {
      for (const [s, e] of spans) {
        const last = touching.get(issueId, source, s, s) as { id: number } | undefined;
        if (last) extend.run(e, last.id);
        else insert.run(issueId, s, e, source);
      }
    })();
  }

  addManual(issueId: string, at: number, ms: number): void {
    issueId = issueKey(issueId);
    this.db
      .prepare(
        "INSERT INTO issue_time (issue_id, kind, start_at, end_at, adjust_ms) VALUES (?, 'manual', ?, ?, ?)",
      )
      .run(issueId, at, at, Math.round(ms));
  }

  /**
   * The issue's time not yet logged: activity spans that join across short gaps,
   * those that join nothing (see spans.ts), the UAT timer's and time away counted
   * on their own too, and the net manual adjustment.
   */
  open(issueId: string, next = false): OpenTime {
    issueId = issueKey(issueId);
    return this.openOf([issueId], next).get(issueId)!;
  }

  /**
   * `open` for each of these issues, in one query: the Time tab and each time
   * away's offers need many at once. `next`: only what the issue's next Done
   * would take (afterHeld), a stretch across a Done still held from that on.
   */
  openOf(ids: readonly string[], next = false): Map<string, OpenTime> {
    ids = ids.map(issueKey);
    const rows = ids.length
      ? (this.db
          .prepare(
            `SELECT issue_id, kind, source, CASE WHEN ? AND kind = 'activity' AND h > start_at THEN h ELSE start_at END AS start_at,
               end_at, exact, adjust_ms
             FROM (SELECT *, ${heldAt('issue_time.issue_id')} AS h FROM issue_time
               WHERE issue_id IN (SELECT value FROM json_each(?)) AND entry_id IS NULL)
             WHERE NOT ? OR ${afterHeld('h')}`,
          )
          .all(next ? 1 : 0, JSON.stringify(ids), next ? 1 : 0) as TimeRow[])
      : [];
    const of = byIssue(rows);
    return new Map(ids.map((id) => [id, timeOf(of.get(id) ?? [])]));
  }

  /** An entry's time, as `open` has an issue's, and what its runs billed as desk time as it was logged (desk_json). */
  entryTime(entryId: string): { time: OpenTime; runDesk: Map<string, number> } {
    const rows = this.db
      .prepare(
        'SELECT issue_id, kind, source, start_at, end_at, exact, adjust_ms FROM issue_time WHERE entry_id = ?',
      )
      .all(entryId) as TimeRow[];
    const { desk_json } = this.db
      .prepare('SELECT desk_json FROM issue_entries WHERE id = ?')
      .get(entryId) as {
      desk_json: string;
    };
    return {
      time: timeOf(rows),
      runDesk: new Map(Object.entries(JSON.parse(desk_json) as Record<string, number>)),
    };
  }

  /** All the issue's activity, logged or not: what it has counted at any point. */
  allActivity(issueId: string): AllActivity {
    issueId = issueKey(issueId);
    return this.allActivityOf([issueId]).get(issueId)!;
  }

  /** `allActivity` for each of these issues, in one query. */
  allActivityOf(ids: readonly string[]): Map<string, AllActivity> {
    ids = ids.map(issueKey);
    const rows = ids.length
      ? (this.db
          .prepare(
            "SELECT issue_id, source, start_at, end_at, exact FROM issue_time WHERE issue_id IN (SELECT value FROM json_each(?)) AND kind = 'activity'",
          )
          .all(JSON.stringify(ids)) as Array<ActivityRow & { issue_id: string }>)
      : [];
    const of = byIssue(rows);
    return new Map(ids.map((id) => [id, bySource(of.get(id) ?? [])]));
  }

  /**
   * The person's own time, logged or not, overlapping `start`–`end`: on any
   * issue (in the app, time away they counted, or the UAT timer) or none. They
   * can't have spent it twice.
   */
  personTimeIn(start: number, end: number, exceptUatOf: string | null = null): Array<[number, number]> {
    return (
      this.db
        .prepare(
          `SELECT start_at, end_at FROM issue_time
             WHERE kind = 'activity' AND (source IN ('away', 'uat') OR exact = 1) AND start_at < ? AND end_at > ?
               AND NOT (source = 'uat' AND entry_id IS NULL AND issue_id IS ?)
           UNION ALL SELECT start_at, end_at FROM person_time WHERE start_at < ? AND end_at > ?`,
        )
        .all(end, start, exceptUatOf && issueKey(exceptUatOf), end, start) as Array<{
        start_at: number;
        end_at: number;
      }>
    ).map((r) => [r.start_at, r.end_at]);
  }

  /** The UAT timer's saved time, on any issue, overlapping `start`–`end`. */
  uatTimeIn(start: number, end: number): Array<[number, number]> {
    return (
      this.db
        .prepare(
          "SELECT start_at, end_at FROM issue_time WHERE kind = 'activity' AND source = 'uat' AND start_at < ? AND end_at > ?",
        )
        .all(end, start) as Array<{ start_at: number; end_at: number }>
    ).map((r) => [r.start_at, r.end_at]);
  }

  /** Whether any time away, logged or not, was counted on any issue between `start` and `end`. */
  awayCountedIn(start: number, end: number): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM issue_time WHERE kind = 'activity' AND source = 'away' AND start_at >= ? AND end_at <= ? LIMIT 1",
      )
      .get(start, end);
  }

  /**
   * Issues the person was on within `withinMs` before `start` (when they left)
   * or after `end` (when they came back): in a chat on it, or timing UAT on it.
   */
  issuesAround(start: number, end: number, withinMs: number): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT issue_id FROM issue_time WHERE kind = 'activity' AND source IN ('person', 'uat')
             AND ((start_at <= ? AND end_at >= ?) OR (start_at <= ? AND end_at >= ?)) ORDER BY issue_id`,
        )
        .all(start, start - withinMs, end + withinMs, end) as Array<{ issue_id: string }>
    ).map((r) => r.issue_id);
  }

  /**
   * What desk time (spans.ts deskTime) is worked out from, for every agent run
   * not logged yet: all runs overlapping them (logged or not, as they share
   * each minute), and the person's time from IDLE_MS + TAIL_MS before (their
   * last input before a run can bill its tail). `since`: where runs not saved
   * yet start, so they're covered before any of theirs is.
   */
  deskInputs(since = Infinity): DeskInputs {
    const first = this.db
      .prepare(
        `SELECT MIN(start_at) AS at FROM issue_time WHERE kind = 'activity' AND entry_id IS NULL AND ${RUN}`,
      )
      .get() as { at: number | null };
    return this.deskInputsFrom(Math.min(first.at ?? Infinity, since));
  }

  /** `deskInputs` for everything from `from` on (today's total takes it from midnight). */
  deskInputsFrom(from: number): DeskInputs {
    if (!Number.isFinite(from)) return { runs: [], handsOn: [], present: [] };
    const back = from - IDLE_MS - TAIL_MS;
    const runs = (
      this.db
        .prepare(
          `SELECT issue_id, start_at, end_at, entry_id FROM issue_time WHERE kind = 'activity' AND end_at > ? AND ${RUN}`,
        )
        .all(from) as Array<{ issue_id: string; start_at: number; end_at: number; entry_id: string | null }>
    ).map((r) => ({ issueId: r.issue_id, span: [r.start_at, r.end_at] as Span, open: r.entry_id === null }));
    const span = (r: { start_at: number; end_at: number }): Span => [r.start_at, r.end_at];
    const handsOn = (
      this.db
        .prepare(
          `SELECT start_at, end_at FROM issue_time WHERE kind = 'activity' AND end_at > ? AND NOT ${RUN}`,
        )
        .all(back) as Array<{ start_at: number; end_at: number }>
    ).map(span);
    const mine = this.db
      .prepare('SELECT place, start_at, end_at FROM person_time WHERE end_at > ?')
      .all(back) as Array<{ place: string; start_at: number; end_at: number }>;
    const of = (places: string[]) => mine.filter((r) => places.includes(r.place)).map(span);
    return {
      runs,
      // A no-issue thread's time is held for the issue it may get (T2), so no run bills it yet.
      handsOn: [...handsOn, ...of(['held', 'unplaced', 'business', 'thread'])],
      present: of(['desk', 'loose']),
    };
  }

  /** Net time added or taken off by hand since `at`, on any issue. (Not desk rework: deskTime has that.) */
  adjustedSince(at: number): number {
    return (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(adjust_ms), 0) AS ms FROM issue_time WHERE kind = 'manual' AND NOT ${DESK_REWORK} AND start_at >= ?`,
        )
        .get(at) as { ms: number }
    ).ms;
  }

  /** The desk time the issue's open runs bill, per local day, from what's saved. */
  private runDesk(issueId: string): Map<string, number> {
    const inputs = this.deskInputs();
    return deskTime(inputs.runs, inputs.handsOn, inputs.present).get(issueKey(issueId)) ?? new Map();
  }

  /**
   * What logged runs have billed as desk time on each day from `since`'s on,
   * per issue: what each entry's runs billed as it was logged (desk_json),
   * and their desk rework since. What they bill now, less this, is still to
   * bill (TimeKeeper.bill), whatever changed it.
   */
  billedDesk(since: number): DeskTime {
    const from = dayOf(since);
    const out: DeskTime = new Map();
    const add = (issueId: string, date: string, ms: number) => {
      if (date < from) return;
      const days = out.get(issueId) ?? new Map<string, number>();
      days.set(date, (days.get(date) ?? 0) + ms);
      out.set(issueId, days);
    };
    const entries = this.db
      .prepare('SELECT issue_id, desk_json FROM issue_entries WHERE completed_at >= ?')
      .all(dayStart(from)) as Array<{ issue_id: string; desk_json: string }>;
    for (const e of entries)
      for (const [date, ms] of Object.entries(JSON.parse(e.desk_json) as Record<string, number>))
        add(e.issue_id, date, ms);
    const rework = this.db
      .prepare(
        `SELECT issue_id, start_at, adjust_ms FROM issue_time WHERE ${OWN_DESK_REWORK} AND start_at >= ?`,
      )
      .all(dayStart(from)) as Array<{ issue_id: string; start_at: number; adjust_ms: number }>;
    for (const r of rework) add(r.issue_id, dayOf(r.start_at), r.adjust_ms);
    return out;
  }

  /**
   * Migration 037: entries logged before desk_json get what their runs bill
   * now, less their desk rework since, on each issue's latest entry, so the
   * first rebill after bills only what changes then.
   */
  backfillLoggedDesk(): void {
    const inputs = this.deskInputsFrom(0);
    const runs = inputs.runs.map((r) => ({ ...r, open: !r.open }));
    const billing = deskTime(runs, inputs.handsOn, inputs.present);
    const billed = this.billedDesk(0);
    const latest = this.db
      .prepare(
        'SELECT e.id, e.issue_id FROM issue_entries e WHERE e.rowid = (SELECT f.rowid FROM issue_entries f WHERE f.issue_id = e.issue_id ORDER BY f.completed_at DESC, f.rowid DESC LIMIT 1)',
      )
      .all() as Array<{ id: string; issue_id: string }>;
    const set = this.db.prepare('UPDATE issue_entries SET desk_json = ? WHERE id = ?');
    for (const e of latest) {
      const [is, was] = [billing.get(e.issue_id), billed.get(e.issue_id)];
      const desk: Record<string, number> = {};
      for (const date of new Set([...(is?.keys() ?? []), ...(was?.keys() ?? [])])) {
        const ms = (is?.get(date) ?? 0) - (was?.get(date) ?? 0);
        if (ms) desk[date] = ms;
      }
      set.run(JSON.stringify(desk), e.id);
    }
  }

  /**
   * The issue's logged runs billed `ms` more desk time on `date` than they had
   * (less, if negative), as what the person said about their time changed
   * (`key`, DESK_REWORK). `claim`: the issue whose counted time took it (or
   * gave it back), if any. It's time to log onto the issue's entry, or take
   * off it as the claim wins (rule 8: each minute bills once), netted with
   * what's open of the same change and claim; then what invoiced entries kept
   * of the change is settled anew (settle).
   */
  reworkDesk(issueId: string, date: string, ms: number, key: number, claim: string | null): void {
    const g = { issueId: issueKey(issueId), at: dayStart(date), key };
    this.db.transaction(() => {
      this.addOpen(g, Math.round(ms), claim && issueKey(claim), null);
      if (this.unsettled) this.unsettled.set(`${g.issueId} ${g.at} ${g.key}`, g);
      else this.settle(g);
    })();
  }

  /** Adds `ms` to the desk rework that's open of this one's (DeskGroup, claim, instead_of), kept as one row: none, if it nets to 0. */
  private addOpen(g: DeskGroup, ms: number, claim: string | null, insteadOf: string | null): void {
    const open = this.db
      .prepare(
        `SELECT id, adjust_ms FROM issue_time WHERE ${DESK_REWORK} AND issue_id = ? AND start_at = ? AND end_at = ? AND claim IS ? AND instead_of IS ? AND entry_id IS NULL`,
      )
      .all(g.issueId, g.at, g.key, claim, insteadOf) as Array<{ id: number; adjust_ms: number }>;
    const total = open.reduce((t, r) => t + r.adjust_ms, ms);
    const del = this.db.prepare('DELETE FROM issue_time WHERE id = ?');
    for (const r of open) del.run(r.id);
    if (total)
      this.db
        .prepare(
          "INSERT INTO issue_time (issue_id, kind, start_at, end_at, adjust_ms, source, claim, instead_of) VALUES (?, 'manual', ?, ?, ?, 'agent', ?, ?)",
        )
        .run(g.issueId, g.at, g.key, total, claim, insteadOf);
  }

  /**
   * Has what invoiced entries kept of a change's desk rework on the issue
   * (kept_ms, keepInvoiced) bill once, from where the change stands now, not
   * the order it got there (a claim undone can change what another took). Of
   * it, what the change still takes off the issue (claimed) comes off the
   * claims taking it, in proportion; a share with no claim, nothing else
   * bills. The rest no longer comes off: time the change put back since, still
   * to log, stays on the kept entry instead (moved onto it), and what's left
   * the issue gives up on its own later entries. Giving up is desk rework
   * `instead_of` the issue. What a giver's own invoiced entry kept stays
   * (billed twice), and isn't asked for again.
   */
  private settle(g: DeskGroup): void {
    const { issueId, at, key } = g;
    const own = this.db
      .prepare(
        `SELECT id, adjust_ms, kept_ms, claim, entry_id FROM issue_time WHERE ${OWN_DESK_REWORK} AND issue_id = ? AND start_at = ? AND end_at = ? ORDER BY id`,
      )
      .all(issueId, at, key) as Array<{
      id: number;
      adjust_ms: number;
      kept_ms: number;
      claim: string | null;
      entry_id: string | null;
    }>;
    const net = own.reduce((t, r) => t + r.adjust_ms, 0);
    const kept = own.filter((r) => r.kept_ms > 0);
    const keptMs = kept.reduce((t, r) => t + r.kept_ms, 0);
    const claimed = Math.min(keptMs, Math.max(0, -net));
    let unclaimed = keptMs - claimed;
    // Moving keeps each claim's net as it was, so what the claims take stays true.
    const keep = this.db.prepare('UPDATE issue_time SET kept_ms = kept_ms - ? WHERE id = ?');
    const onto = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, adjust_ms, source, claim, entry_id, kept_onto) VALUES (?, 'manual', ?, ?, ?, 'agent', ?, ?, 1)",
    );
    const shrink = this.db.prepare('UPDATE issue_time SET adjust_ms = adjust_ms - ? WHERE id = ?');
    const del = this.db.prepare('DELETE FROM issue_time WHERE id = ?');
    for (const r of own) {
      if (unclaimed <= 0) break;
      if (r.entry_id !== null || r.adjust_ms <= 0) continue;
      let move = Math.min(r.adjust_ms, unclaimed);
      unclaimed -= move;
      if (move === r.adjust_ms) del.run(r.id);
      else shrink.run(move, r.id);
      for (const k of kept) {
        const y = Math.min(move, k.kept_ms);
        if (y <= 0) continue;
        k.kept_ms -= y;
        move -= y;
        keep.run(y, k.id);
        onto.run(issueId, at, key, y, r.claim, k.entry_id);
      }
    }
    const takes = new Map<string | null, number>();
    for (const r of own) takes.set(r.claim, (takes.get(r.claim) ?? 0) + r.adjust_ms);
    const takers = [...takes].filter(([, ms]) => ms < 0);
    const owed = new Map([[issueId, unclaimed]]);
    if (claimed > 0) {
      const part = shares(
        claimed,
        takers.map(([, ms]) => -ms),
      );
      takers.forEach(([claim], i) => {
        if (claim) owed.set(claim, (owed.get(claim) ?? 0) + (part[i] ?? 0));
      });
    }
    const given = this.db
      .prepare(
        `SELECT issue_id, SUM(adjust_ms) AS ms, SUM(kept_ms) AS kept FROM issue_time WHERE ${DESK_REWORK} AND instead_of = ? AND start_at = ? AND end_at = ? GROUP BY issue_id`,
      )
      .all(issueId, at, key) as Array<{ issue_id: string; ms: number; kept: number }>;
    for (const giver of new Set([...owed.keys(), ...given.map((x) => x.issue_id)])) {
      const had = given.find((x) => x.issue_id === giver) ?? { ms: 0, kept: 0 };
      // What Harvest has of it: logged, open still, or kept as invoiced.
      const has = had.ms + had.kept;
      const ms = Math.min(0, had.kept - (owed.get(giver) ?? 0)) - has;
      if (ms) this.addOpen({ ...g, issueId: giver }, ms, null, issueId);
    }
  }

  /**
   * The majordomo reported a line of entry `entryId` (`d`) invoiced: the time
   * it takes off (desk rework) stays on its Harvest entry, so it comes off
   * elsewhere instead (settle). Returns what of it stays billed twice: what a
   * giver gave up that its own invoiced entry kept.
   */
  private keepInvoiced(entryId: string, d: DayTime): number {
    const month = d.date.slice(0, 7);
    const rows = (
      this.db
        .prepare(
          `SELECT id, issue_id, start_at, end_at, adjust_ms, kept_ms, instead_of FROM issue_time WHERE entry_id = ? AND ${DESK_REWORK} AND adjust_ms + kept_ms < 0 ORDER BY id`,
        )
        .all(entryId) as Array<{
        id: number;
        issue_id: string;
        start_at: number;
        end_at: number;
        adjust_ms: number;
        kept_ms: number;
        instead_of: string | null;
      }>
    ).filter((r) => dayOf(r.start_at).slice(0, 7) === month);
    const room = rows.map((r) => -r.adjust_ms - r.kept_ms);
    const off = room.reduce((t, ms) => t + ms, 0);
    const line = Math.round(-d.hours * 3_600_000);
    // A line is in hundredths of an hour (spans.ts hours): within that, it's these rows' exact time.
    const left = Math.abs(off - line) <= 18_000 ? off : Math.min(off, line);
    if (left <= 0) return 0;
    let twice = 0;
    const groups = new Map<string, DeskGroup>();
    // A line nets its rows, so which took the time it kept can't be told: each keeps its share.
    const part = shares(left, room);
    rows.forEach((r, i) => {
      const take = part[i] ?? 0;
      if (take <= 0) return;
      this.db.prepare('UPDATE issue_time SET kept_ms = kept_ms + ? WHERE id = ?').run(take, r.id);
      if (r.instead_of !== null) twice += take;
      const of = r.instead_of ?? r.issue_id;
      groups.set(`${of} ${r.start_at} ${r.end_at}`, { issueId: of, at: r.start_at, key: r.end_at });
    });
    for (const g of groups.values()) this.settle(g);
    return twice;
  }

  /**
   * The majordomo reported a line (`d`) it had reported invoiced as not after
   * all: what keepInvoiced kept of its month on entry `entryId` came off its
   * Harvest entry. What was put back since and moved onto the entry (settle)
   * goes back to be logged, then what's kept is let go, up to the line's time
   * (an entry can have more than one line in a month, takeOffs). Settled
   * again, the claims no longer give it up.
   */
  private unkeep(entryId: string, d: DayTime): void {
    const month = d.date.slice(0, 7);
    const inMonth = <T extends { start_at: number }>(rows: T[]) =>
      rows.filter((r) => dayOf(r.start_at).slice(0, 7) === month);
    const takes = inMonth(
      this.db
        .prepare(
          `SELECT id, issue_id, start_at, end_at, kept_ms, instead_of FROM issue_time WHERE entry_id = ? AND ${DESK_REWORK} AND kept_ms > 0 ORDER BY id`,
        )
        .all(entryId) as Array<{
        id: number;
        issue_id: string;
        start_at: number;
        end_at: number;
        kept_ms: number;
        instead_of: string | null;
      }>,
    );
    const groups = new Map<string, DeskGroup>();
    const group = (issueId: string, at: number, key: number) =>
      groups.set(`${issueId} ${at} ${key}`, { issueId, at, key });
    let left = Math.round(-d.hours * 3_600_000);
    // Moved onto the entry from the rows these keep, in that group.
    const onto = inMonth(
      this.db
        .prepare(
          `SELECT id, issue_id, start_at, end_at, adjust_ms, claim FROM issue_time WHERE entry_id = ? AND kept_onto = 1 ORDER BY id DESC`,
        )
        .all(entryId) as Array<{
        id: number;
        issue_id: string;
        start_at: number;
        end_at: number;
        adjust_ms: number;
        claim: string | null;
      }>,
    );
    for (const r of onto) {
      if (left <= 0) break;
      const back = Math.min(left, r.adjust_ms);
      left -= back;
      if (back === r.adjust_ms)
        this.db.prepare('UPDATE issue_time SET entry_id = NULL, kept_onto = 0 WHERE id = ?').run(r.id);
      else {
        this.db.prepare('UPDATE issue_time SET adjust_ms = adjust_ms - ? WHERE id = ?').run(back, r.id);
        this.addOpen({ issueId: r.issue_id, at: r.start_at, key: r.end_at }, back, r.claim, null);
      }
      group(r.issue_id, r.start_at, r.end_at);
    }
    const part = shares(
      Math.max(0, left),
      takes.map((r) => r.kept_ms),
    );
    takes.forEach((r, i) => {
      const go = Math.min(part[i] ?? 0, r.kept_ms);
      if (go > 0) this.db.prepare('UPDATE issue_time SET kept_ms = kept_ms - ? WHERE id = ?').run(go, r.id);
      group(r.instead_of ?? r.issue_id, r.start_at, r.end_at);
    });
    for (const g of groups.values()) this.settle(g);
  }

  /** The desk rework the change `key` billed that's open still (reworkDesk), per issue and day. */
  deskReworkOf(key: number): Map<string, Map<string, number>> {
    const out = new Map<string, Map<string, number>>();
    const rows = this.db
      .prepare(
        `SELECT issue_id, start_at, adjust_ms FROM issue_time WHERE ${OWN_DESK_REWORK} AND entry_id IS NULL AND end_at = ?`,
      )
      .all(key) as Array<{ issue_id: string; start_at: number; adjust_ms: number }>;
    for (const r of rows) {
      const days = out.get(r.issue_id) ?? new Map<string, number>();
      days.set(dayOf(r.start_at), (days.get(dayOf(r.start_at)) ?? 0) + r.adjust_ms);
      out.set(r.issue_id, days);
    }
    return out;
  }

  /** The spans of agent runs not logged yet overlapping `start`–`end`, on any issue. */
  openRuns(start: number, end: number): Span[] {
    return union(
      (
        this.db
          .prepare(
            `SELECT start_at, end_at FROM issue_time WHERE kind = 'activity' AND ${RUN} AND entry_id IS NULL
               AND start_at < ? AND end_at > ?`,
          )
          .all(end, start) as Array<{ start_at: number; end_at: number }>
      ).map((r): Span => [r.start_at, r.end_at]),
    );
  }

  /** Whether an agent ran on any issue between `start` and `end`: the "at my desk" choice is offered then. */
  ranIn(start: number, end: number): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM issue_time WHERE kind = 'activity' AND start_at < ? AND end_at > ? AND ${RUN} LIMIT 1`,
      )
      .get(end, start);
  }

  /** The UAT timer's saved time between `start` and `end` (the issue it was on), not logged yet. */
  uatIn(start: number, end: number): { issueId: string; spans: Span[] } | null {
    const rows = this.db
      .prepare(
        "SELECT issue_id, start_at, end_at FROM issue_time WHERE kind = 'activity' AND source = 'uat' AND entry_id IS NULL AND start_at < ? AND end_at > ? ORDER BY start_at",
      )
      .all(end, start) as Array<{ issue_id: string; start_at: number; end_at: number }>;
    if (!rows.length) return null;
    const issueId = rows.at(-1)!.issue_id;
    const spans = rows
      .filter((r) => r.issue_id === issueId)
      .map((r): Span => [Math.max(r.start_at, start), Math.min(r.end_at, end)])
      .filter(([s, e]) => e > s);
    return spans.length ? { issueId, spans } : null;
  }

  /** The UAT timer's saved time on the issue that ends at or after `from`, not logged yet. */
  uatOf(issueId: string, from: number): Span[] {
    return (
      this.db
        .prepare(
          "SELECT start_at, end_at FROM issue_time WHERE kind = 'activity' AND source = 'uat' AND entry_id IS NULL AND issue_id = ? AND end_at >= ?",
        )
        .all(issueKey(issueId), from) as Array<{ start_at: number; end_at: number }>
    ).map((r): Span => [r.start_at, r.end_at]);
  }

  /**
   * Cuts the UAT timer's time on the issue between `start` and `end` off (not
   * logged time): it wasn't testing. Returns what it took off.
   */
  dropUat(issueId: string, start: number, end: number): Span[] {
    issueId = issueKey(issueId);
    const rows = this.db.prepare(
      "SELECT id, issue_id, start_at, end_at FROM issue_time WHERE kind = 'activity' AND source = 'uat' AND entry_id IS NULL AND issue_id = ? AND start_at < ? AND end_at > ?",
    );
    const del = this.db.prepare('DELETE FROM issue_time WHERE id = ?');
    const insert = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, exact) VALUES (?, 'activity', ?, ?, 'uat', 1)",
    );
    return this.db.transaction(() => {
      const cut: Span[] = [];
      for (const r of rows.all(issueId, end, start) as Array<{
        id: number;
        issue_id: string;
        start_at: number;
        end_at: number;
      }>) {
        del.run(r.id);
        const row: Span[] = [[r.start_at, r.end_at]];
        cut.push(...intersect(row, [[start, end]]));
        for (const [s, e] of subtract(row, [[start, end]])) insert.run(r.issue_id, s, e);
      }
      return cut;
    })();
  }

  /** Splits the issue's open UAT rows at the edges of `spans`; returns the ids of the rows inside them. */
  private splitUat(issueId: string, spans: readonly Span[]): number[] {
    if (!spans.length) return [];
    const rows = this.db
      .prepare(
        "SELECT id, start_at, end_at FROM issue_time WHERE kind = 'activity' AND source = 'uat' AND entry_id IS NULL AND issue_id = ?",
      )
      .all(issueId) as Array<{ id: number; start_at: number; end_at: number }>;
    const del = this.db.prepare('DELETE FROM issue_time WHERE id = ?');
    const insert = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, exact) VALUES (?, 'activity', ?, ?, 'uat', 1)",
    );
    const inside: number[] = [];
    for (const r of rows) {
      const row: Span[] = [[r.start_at, r.end_at]];
      const held = intersect(row, spans);
      if (!held.length) continue;
      del.run(r.id);
      for (const [s, e] of held) inside.push(Number(insert.run(issueId, s, e).lastInsertRowid));
      for (const [s, e] of subtract(row, spans)) insert.run(issueId, s, e);
    }
    return inside;
  }

  /** The person answered whether the UAT timer's time in this time away was testing; `cut`: what that took off. */
  answerUat(id: string, at: number, cut: UatCut | null = null): void {
    this.db
      .prepare('UPDATE time_away SET uat_answered_at = ?, uat_cut_json = ? WHERE id = ?')
      .run(at, cut && JSON.stringify(cut), id);
  }

  /**
   * Their answer to the time away is undone: the UAT time it took off comes
   * back, and it's asked about again. The run it stopped runs on (counting up
   * to `now`, as it would have) only if it would still be running: undone
   * soon enough that the app would have seen it (uatEnd), with no run since
   * and the issue not done since. Only an answer that cut some ("Testing"
   * cuts none it keeps) is undone.
   */
  unanswerUat(id: string, now: number): void {
    this.db.transaction(() => {
      const cut = this.away(id)?.uatCut;
      if (!cut) return;
      const insert = this.db.prepare(
        "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, exact) VALUES (?, 'activity', ?, ?, 'uat', 1)",
      );
      for (const [s, e] of cut.spans) insert.run(cut.issueId, s, e);
      const t = cut.timer;
      if (
        t &&
        uatEnd(t, now) === now &&
        !this.uatTimer() &&
        !this.uatTimeIn(t.lastSeenAt, now).some(([s, e]) => e > s) &&
        (this.lastCompletedAt(cut.issueId) ?? -Infinity) < t.lastSeenAt
      ) {
        this.db
          .prepare('INSERT INTO uat_timer (id, issue_id, started_at, last_seen_at) VALUES (1, ?, ?, ?)')
          .run(cut.issueId, t.startedAt, t.lastSeenAt);
        this.uatSeen(now);
      }
      this.db
        .prepare('UPDATE time_away SET uat_answered_at = NULL, uat_cut_json = NULL WHERE id = ?')
        .run(id);
    })();
  }

  /** The person was seen using the app at `at`. Returns when they were last seen before that, if ever. */
  seen(at: number): number | null {
    return this.db.transaction(() => {
      const r = this.db.prepare('SELECT last_seen_at FROM presence WHERE id = 1').get() as
        { last_seen_at: number } | undefined;
      this.db
        .prepare(
          'INSERT INTO presence (id, last_seen_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at)',
        )
        .run(at);
      return r?.last_seen_at ?? null;
    })();
  }

  /**
   * The app is running at `at` (migration 038). As the clock has it now, not
   * the latest ever: a clock set back would otherwise leave it ahead, and the
   * time the app is closed next would count as open. The person last seen
   * later was seen before the clock was set back, so then too: left ahead, the
   * time since would never count, nor what agents ran meanwhile wait for them
   * to say (TimeKeeper.confirmed). seen keeps the latest, as a message
   * written before can arrive after. A time closed recorded while the clock
   * was ahead goes back to it too: left dated ahead, time the app is open once
   * the clock reaches it would be taken off as closed (closedIn).
   */
  ran(at: number): void {
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO app_ran (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at')
        .run(at);
      this.db.prepare('UPDATE presence SET last_seen_at = ? WHERE last_seen_at > ?').run(at, at);
      this.db.prepare('DELETE FROM app_closed WHERE start_at >= ?').run(at);
      this.db.prepare('UPDATE app_closed SET end_at = ? WHERE end_at > ?').run(at, at);
    })();
  }

  /**
   * The app started at `at`: it was closed from when it was last known
   * running (from when the person was last seen, if that's not known: a
   * version before 038 was running then).
   */
  started(at: number): void {
    this.db.transaction(() => {
      const from = Math.min(this.lastRan() ?? this.lastSeen() ?? at, at);
      if (from < at) this.db.prepare('INSERT INTO app_closed (start_at, end_at) VALUES (?, ?)').run(from, at);
      this.ran(at);
    })();
  }

  /** When the app was closed between `start` and `end`. */
  closedIn(start: number, end: number): Span[] {
    return (
      this.db
        .prepare(
          'SELECT start_at, end_at FROM app_closed WHERE end_at > ? AND start_at < ? ORDER BY start_at',
        )
        .all(start, end) as Array<{ start_at: number; end_at: number }>
    ).map((r): Span => [Math.max(r.start_at, start), Math.min(r.end_at, end)]);
  }

  /** The last moment the app was known to be running, if ever. */
  lastRan(): number | null {
    return (
      (this.db.prepare('SELECT at FROM app_ran WHERE id = 1').pluck().get() as number | undefined) ?? null
    );
  }

  /** When the person last used the app, if ever. */
  lastSeen(): number | null {
    const r = this.db.prepare('SELECT last_seen_at FROM presence WHERE id = 1').get() as
      { last_seen_at: number } | undefined;
    return r?.last_seen_at ?? null;
  }

  addAway(start: number, end: number): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO time_away (id, start_at, end_at) VALUES (?, ?, ?)').run(id, start, end);
    return id;
  }

  away(id: string): AwayRecord | undefined {
    const r = this.db.prepare('SELECT * FROM time_away WHERE id = ?').get(id) as AwayRow | undefined;
    return r && toAway(r);
  }

  /** Time away still asked about, oldest first. */
  openAways(): AwayRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM time_away WHERE answered_at IS NULL ORDER BY start_at, rowid')
        .all() as AwayRow[]
    ).map(toAway);
  }

  /** The desk time Undo of "At my desk" took off the time away, that no answer since has counted. */
  setDeskUndone(id: string, spans: readonly Span[]): void {
    this.db
      .prepare('UPDATE time_away SET desk_undone_json = ? WHERE id = ?')
      .run(spans.length ? JSON.stringify(spans) : null, id);
  }

  answerAway(id: string, at: number): void {
    this.db.prepare('UPDATE time_away SET answered_at = ? WHERE id = ? AND answered_at IS NULL').run(at, id);
  }

  /** Time away counted on the issue: rows of their own (not joined onto others), so Undo can find them. */
  addAwayTime(issueId: string, spans: ReadonlyArray<readonly [number, number]>): void {
    issueId = issueKey(issueId);
    const insert = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source) VALUES (?, 'activity', ?, ?, 'away')",
    );
    this.db.transaction(() => {
      for (const [s, e] of spans) insert.run(issueId, s, e);
    })();
  }

  /** Undoes time away counted on the issue between `start` and `end`, unless it's been logged. */
  uncountAway(issueId: string, start: number, end: number): void {
    issueId = issueKey(issueId);
    this.db
      .prepare(
        "DELETE FROM issue_time WHERE issue_id = ? AND kind = 'activity' AND source = 'away' AND entry_id IS NULL AND start_at >= ? AND end_at <= ?",
      )
      .run(issueId, start, end);
  }

  /** Issues the app knows, latest worked on first (rowid: newest known first, among ones with no time). */
  recentIssues(limit = 50): KnownIssue[] {
    return (
      this.db
        .prepare(
          'SELECT i.* FROM issues i LEFT JOIN issue_time t ON t.issue_id = i.id GROUP BY i.id ORDER BY MAX(t.end_at) DESC NULLS LAST, i.rowid DESC LIMIT ?',
        )
        .all(limit) as IssueRow[]
    ).map(toIssue);
  }

  /** The UAT timer running, if any. */
  uatTimer(): UatTimer | null {
    const r = this.db.prepare('SELECT * FROM uat_timer WHERE id = 1').get() as
      { issue_id: string; started_at: number; last_seen_at: number } | undefined;
    return r ? { issueId: r.issue_id, startedAt: r.started_at, lastSeenAt: r.last_seen_at } : null;
  }

  /**
   * The UAT timer was running at `at`: its time so far is saved and its last
   * moment known real moves up, together, so a crash counts up to there.
   */
  uatSeen(at: number): void {
    this.db.transaction(() => {
      const t = this.uatTimer();
      if (!t || at <= t.lastSeenAt) return;
      this.addPersonTime(t.issueId, [[t.lastSeenAt, at]], 'uat');
      this.db.prepare('UPDATE uat_timer SET last_seen_at = ? WHERE id = 1').run(at);
    })();
  }

  startUat(issueId: string, at: number): void {
    issueId = issueKey(issueId);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM uat_timer').run();
      this.db
        .prepare('INSERT INTO uat_timer (id, issue_id, started_at, last_seen_at) VALUES (1, ?, ?, ?)')
        .run(issueId, at, at);
      // Opens a done issue again (rework), and shows it ticking.
      this.addPersonTime(issueId, [[at, at]], 'uat');
    })();
  }

  /** Stops the timer; its time up to `at` counts. */
  stopUat(at: number): UatTimer | null {
    return this.db.transaction(() => {
      const t = this.uatTimer();
      if (!t) return null;
      this.uatSeen(at);
      this.db.prepare('DELETE FROM uat_timer').run();
      return t;
    })();
  }

  /**
   * The issue is done: its open time becomes an entry. `held`: the UAT timer's
   * time on it the person hasn't said was testing (a time away's): it stays
   * open, to go as their answer says. `desk`: what its runs bill as desk time,
   * per day (TimeKeeper's clock has agents at work now in it; by default, from
   * what's saved). `waits`: held for the person's next input (setLines logs
   * it): the majordomo's Done, or one after a Done of the issue still held.
   */
  complete(
    issueId: string,
    at: number,
    days: DayTime[],
    held: readonly Span[] = [],
    desk: ReadonlyMap<string, number> = this.runDesk(issueId),
    waits = false,
  ): IssueEntry {
    issueId = issueKey(issueId);
    const id = randomUUID();
    return this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO issue_entries (id, issue_id, completed_at, days_json, desk_json, held) VALUES (?, ?, ?, '[]', ?, ?)",
        )
        .run(id, issueId, at, JSON.stringify(Object.fromEntries(desk)), waits ? 1 : 0);
      this.assign(id, issueId, held, null);
      return this.setLines(id, days, !waits);
    })();
  }

  /**
   * The time a held entry (complete's `waits`) waited for: what the person's
   * next input put on its issue up to its Done (hands-on, UAT, what their
   * runs billed as desk time). Not what's open from after (rework since),
   * nor `held` (complete).
   */
  fold(entryId: string, held: readonly Span[]): void {
    const { issue_id, completed_at } = this.db
      .prepare('SELECT issue_id, completed_at FROM issue_entries WHERE id = ?')
      .get(entryId) as { issue_id: string; completed_at: number };
    this.db.transaction(() => this.assign(entryId, issue_id, held, completed_at))();
  }

  /**
   * Puts the issue's open time on the entry, but `held` (complete). `upTo`:
   * only what's before then, and desk rework (what logged runs bill, whenever).
   * What's before an earlier Done of the issue still held is that one's. A
   * stretch across either is cut there, as whatever put it down (a time away
   * counted, a message placed) needn't have known of the Done. Desk rework goes
   * on the issue's latest Done, once no later one is held: it's of the issue,
   * not of a run, so it may take off what a later one's runs billed, and only
   * the latest can take that off the ones before it (takeOffs; logHeld logs
   * them in order).
   */
  private assign(entryId: string, issueId: string, held: readonly Span[], upTo: number | null): void {
    const kept = this.splitUat(issueId, held);
    const from = this.db
      .prepare(
        `SELECT MAX(e.completed_at) FROM issue_entries e, issue_entries own WHERE own.id = ?
           AND e.issue_id = own.issue_id AND e.held = 1 AND (e.completed_at, e.rowid) < (own.completed_at, own.rowid)`,
      )
      .pluck()
      .get(entryId) as number | null;
    const latest = !this.db
      .prepare(
        `SELECT 1 FROM issue_entries e, issue_entries own WHERE own.id = ?
           AND e.issue_id = own.issue_id AND e.held = 1 AND (e.completed_at, e.rowid) > (own.completed_at, own.rowid)`,
      )
      .get(entryId);
    for (const at of [from, upTo]) if (at !== null) this.cutAt(issueId, at, kept);
    this.db
      .prepare(
        `UPDATE issue_time SET entry_id = ? WHERE issue_id = ? AND entry_id IS NULL AND id NOT IN (SELECT value FROM json_each(?))
           AND CASE WHEN ${DESK_REWORK} THEN :latest
             ELSE (:upTo IS NULL OR end_at <= :upTo) AND (:from IS NULL OR start_at >= :from) END`,
      )
      .run(entryId, issueId, JSON.stringify(kept), { from, upTo, latest: latest ? 1 : 0 });
  }

  /** Cuts the issue's open stretches across `at` in two, but `kept` (splitUat's), so each side can go on its own entry. */
  private cutAt(issueId: string, at: number, kept: readonly number[]): void {
    const across = this.db
      .prepare(
        `SELECT id FROM issue_time WHERE issue_id = ? AND kind = 'activity' AND entry_id IS NULL
           AND start_at < ? AND end_at > ? AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .pluck()
      .all(issueId, at, at, JSON.stringify(kept)) as number[];
    const after = this.db.prepare(
      `INSERT INTO issue_time (issue_id, kind, start_at, end_at, adjust_ms, source, exact, waiting_agent)
         SELECT issue_id, kind, ?, end_at, adjust_ms, source, exact, waiting_agent FROM issue_time WHERE id = ?`,
    );
    const before = this.db.prepare('UPDATE issue_time SET end_at = ? WHERE id = ?');
    for (const id of across) {
      after.run(at, id);
      before.run(at, id);
    }
  }

  /** The entry's lines; `logged`: it's no longer held (complete's `waits`), and goes to be logged. */
  setLines(entryId: string, days: DayTime[], logged: boolean): IssueEntry {
    return this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE issue_entries SET days_json = ?, held = CASE WHEN ? THEN 0 ELSE held END WHERE id = ?',
        )
        .run(JSON.stringify(days), logged ? 1 : 0, entryId);
      // Harvest has none of it to take off (takeOffs), so it's kept there as soon as it's logged.
      if (logged) for (const d of days) if (d.invoiced) this.keepInvoiced(entryId, d);
      return toEntry(this.db.prepare('SELECT * FROM issue_entries WHERE id = ?').get(entryId) as EntryRow);
    })();
  }

  /** Entries held for the person's next input (complete's `waits`), oldest first. */
  heldEntries(): IssueEntry[] {
    return (
      this.db
        .prepare('SELECT * FROM issue_entries WHERE held = 1 ORDER BY completed_at, rowid')
        .all() as EntryRow[]
    ).map(toEntry);
  }

  /** Every entry, newest first. */
  entries(limit = 500): IssueEntry[] {
    return (
      this.db
        .prepare('SELECT * FROM issue_entries ORDER BY completed_at DESC, rowid DESC LIMIT ?')
        .all(limit) as EntryRow[]
    ).map(toEntry);
  }

  /** The issue's entries, oldest first. */
  entriesOf(issueId: string): IssueEntry[] {
    issueId = issueKey(issueId);
    return (
      this.db
        .prepare('SELECT * FROM issue_entries WHERE issue_id = ? ORDER BY completed_at, rowid')
        .all(issueId) as EntryRow[]
    ).map(toEntry);
  }

  /**
   * The majordomo logged an entry's lines (by their number, from 1) on these
   * Harvest entries: kept on the lines, so rework can go onto the same one. A
   * line that takes time off an invoiced entry keeps it there (keepInvoiced).
   * `twiceMs`: per line, what stays billed twice, as both entries are invoiced.
   * Null: no such entry, or it's held and not yet logged.
   */
  setHarvestIds(
    entryId: string,
    ids: readonly HarvestLine[],
  ): { entry: IssueEntry; twiceMs: Map<number, number> } | null {
    // A held entry's lines are made again when it logs (logHeld): ids kept on
    // them now would land on lines that no longer say the same.
    const row = this.db.prepare('SELECT held FROM issue_entries WHERE id = ?').get(entryId) as
      Pick<EntryRow, 'held'> | undefined;
    if (row?.held === 1) return null;
    const twiceMs = new Map<number, number>();
    const set = setHarvestIds(this.db, 'issue_entries', entryId, ids, (line, d) => {
      if (!d.invoiced) return this.unkeep(entryId, d);
      const ms = this.keepInvoiced(entryId, d);
      if (ms) twiceMs.set(line, ms);
    });
    if (!set) return null;
    const entry = toEntry(
      this.db.prepare('SELECT * FROM issue_entries WHERE id = ?').get(entryId) as EntryRow,
    );
    return { entry, twiceMs };
  }

  /** Entries the majordomo hasn't been handed yet, oldest first. Not one held: it isn't to log yet. */
  unsent(): IssueEntry[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM issue_entries WHERE sent_at IS NULL AND held = 0 ORDER BY completed_at, rowid',
        )
        .all() as EntryRow[]
    ).map(toEntry);
  }

  lastCompletedAt(issueId: string): number | null {
    issueId = issueKey(issueId);
    return this.loggedAt([issueId]).get(issueId) ?? null;
  }

  markSent(id: string, at: number): void {
    this.db.prepare('UPDATE issue_entries SET sent_at = ? WHERE id = ? AND sent_at IS NULL').run(at, id);
  }

  /** "Stop counting": the issue isn't in flight until it's handed out again. */
  release(issue: IssueRef, at: number): void {
    this.upsertIssue(issue);
    this.db.prepare('UPDATE issues SET released_at = ? WHERE id = ?').run(at, issueKey(issue.id));
  }
}

interface PersonTimeRow {
  id: number;
  start_at: number;
  end_at: number;
  client: string | null;
  seen_in: View;
  was_left: 0 | 1;
  message_id: string | null;
}

interface BusinessEntryRow {
  id: string;
  created_at: number;
  days_json: string;
  sent_at: number | null;
}

/**
 * A line of an entry (by its number, from 1) and the Harvest entry the
 * majordomo logged it on. `invoiced`: the line takes time off, and that entry
 * was invoiced, so it was left as it was; false, it wasn't after all (a
 * correction); left out, unchanged.
 */
export interface HarvestLine {
  line: number;
  harvestId: string;
  invoiced?: boolean;
}

/**
 * Keeps the Harvest entries an entry's lines went on, on the lines (days_json),
 * so later time in their month can go onto the same one. `keep`: what's done
 * with a line reported invoiced, or no longer (d.invoiced says which), when
 * that changes (none: no line here can be).
 * False: `table` has no entry `entryId`.
 */
function setHarvestIds(
  db: Db,
  table: 'issue_entries' | 'business_entries',
  entryId: string,
  ids: readonly HarvestLine[],
  keep?: (line: number, d: DayTime) => void,
): boolean {
  return db.transaction(() => {
    const row = db.prepare(`SELECT days_json FROM ${table} WHERE id = ?`).get(entryId) as
      { days_json: string } | undefined;
    if (!row) return false;
    const days = JSON.parse(row.days_json) as DayTime[];
    for (const { line, harvestId, invoiced } of ids) {
      const d = days[line - 1];
      if (!d) throw new Error(`Entry ${entryId} has no line ${line}.`);
      d.harvestId = harvestId;
      if (invoiced && (!keep || d.hours >= 0))
        throw new Error(`Line ${line} takes no time off, so it can't be invoiced.`);
      // Reported again as it was, or (unsaid) not about that: nothing more to keep or let go.
      // Only an explicit false corrects one reported invoiced by mistake.
      if (invoiced === undefined || invoiced === !!d.invoiced) continue;
      if (invoiced) d.invoiced = true;
      else delete d.invoiced;
      keep?.(line, d);
    }
    db.prepare(`UPDATE ${table} SET days_json = ? WHERE id = ?`).run(JSON.stringify(days), entryId);
    return true;
  })();
}

const toBusinessEntry = (r: BusinessEntryRow): BusinessEntry => ({
  id: r.id,
  createdAt: r.created_at,
  days: JSON.parse(r.days_json) as ClientDay[],
  sentAt: r.sent_at,
});

/** The rows' spans, by what `key` makes of each, in the order they come. */
function spansBy<R extends PersonTimeRow, K>(
  rows: readonly R[],
  key: (r: R) => K,
): Map<K, Array<[number, number]>> {
  const out = new Map<K, Array<[number, number]>>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), [r.start_at, r.end_at]]);
  return out;
}

/** Where the person read something, the client of its room, if known, and whether they left without responding. */
export interface ReadIn {
  seenIn: View;
  client: string | null;
  left: boolean;
}

/** A stretch of their reading that's on nothing yet. */
export type Reading = ReadIn & { span: [number, number] };

const toReading = (r: PersonTimeRow): Reading => ({
  span: [r.start_at, r.end_at],
  seenIn: r.seen_in,
  client: r.client,
  left: r.was_left === 1,
});

/** Where the person's time that's on no issue is (see 024_person_time.sql and 032_desk_time.sql). */
export type OffIssue =
  | ({ place: 'held'; messageId: string | null } & ReadIn)
  | ({ place: 'unplaced'; messageId: string } & ReadIn)
  | { place: 'business'; client: string | null }
  | { place: 'thread'; threadId: string; client?: undefined }
  | { place: 'desk' | 'loose'; client?: undefined };

/** A target with its issue id as issueKey has it, so lookups by any form find it. */
const keyed = (t: Target): Target => ('issueId' in t ? { issueId: issueKey(t.issueId) } : t);

/** Time they left without responding after (PersonTimeRepo.leave), up to a time. */
const LEFT = "place = 'held' AND message_id IS NULL AND was_left = 1 AND end_at <= ?";

/** The person's time in the app that isn't on an issue. */
export class PersonTimeRepo {
  constructor(private readonly db: Db) {}

  /** Runs `fn` as one change: time taken from one place is never lost before it's in the next. */
  change<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  add(spans: ReadonlyArray<readonly [number, number]>, to: OffIssue): void {
    const client = to.client ?? null;
    const { seenIn, left, messageId } =
      to.place === 'held' || to.place === 'unplaced' ? to : { seenIn: null, left: false, messageId: null };
    const threadId = to.place === 'thread' ? to.threadId : null;
    const wasLeft = left ? 1 : 0;
    const touching = this.db.prepare(
      'SELECT id, start_at FROM person_time WHERE end_at = ? AND place = ? AND client IS ? AND seen_in IS ? AND was_left = ? AND message_id IS ? AND thread_id IS ? AND entry_id IS NULL ORDER BY id DESC LIMIT 1',
    );
    const extend = this.db.prepare('UPDATE person_time SET end_at = ? WHERE id = ?');
    const insert = this.db.prepare(
      'INSERT INTO person_time (start_at, end_at, place, client, seen_in, was_left, message_id, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.change(() => {
      for (const [start, end] of spans) {
        for (let s = start; s < end;) {
          // Each day's is handed over on its own, so a row never crosses midnight.
          const e = Math.min(end, midnight(s, 1));
          const last = touching.get(s, to.place, client, seenIn, wasLeft, messageId, threadId) as
            { id: number; start_at: number } | undefined;
          if (last && midnight(last.start_at) === midnight(s)) extend.run(e, last.id);
          else insert.run(s, e, to.place, client, seenIn, wasLeft, messageId, threadId);
          s = e;
        }
      }
    });
  }

  /** Takes out the time waiting for a response (none has claimed it, nor did they leave), from `after` up to `upTo`. */
  takeHeld(after: number, upTo: number): Reading[] {
    return this.change(() =>
      this.take("place = 'held' AND message_id IS NULL AND was_left = 0 AND start_at < ? AND end_at > ?", [
        upTo,
        after,
      ]).map((row) => {
        const { span, ...readIn } = toReading(row);
        const [s, e] = [Math.max(span[0], after), Math.min(span[1], upTo)];
        this.add(
          [
            [span[0], s],
            [e, span[1]],
          ],
          { place: 'held', messageId: null, ...readIn },
        );
        return { span: [s, e], ...readIn };
      }),
    );
  }

  /** They left without responding: what they've read since `after` is for no response to come. */
  leave(after: number): void {
    this.change(() => {
      for (const { span, ...readIn } of this.takeHeld(after, Infinity))
        this.add([span], { place: 'held', messageId: null, ...readIn, left: true });
    });
  }

  /** Takes out the time they left without responding after, up to `upTo`. */
  takeLeft(upTo: number): Reading[] {
    return this.take(LEFT, [upTo]).map(toReading);
  }

  /** Runs `change`, which places what takeLeft(upTo) takes: some may go loose (PersonTime.placeLeft). */
  placingLeft<T>(upTo: number, change: () => T): T {
    return this.loosening(LEFT, [upTo], change);
  }

  /** The message never went: its time not on anything yet is claimed by nothing again, and it was no response. */
  unsent(messageId: string): void {
    this.change(() => {
      this.db
        .prepare(
          "UPDATE person_time SET place = 'held', message_id = NULL, asked_in = NULL WHERE place IN ('held', 'unplaced') AND message_id = ?",
        )
        .run(messageId);
      this.db.prepare('DELETE FROM person_responses WHERE message_id = ?').run(messageId);
    });
  }

  /** The person responded, with this in front of them: about these, or with a message that will tell. */
  responded(givenIn: View, at: number, what: { on: readonly Target[] } | { messageId: string }): void {
    this.db
      .prepare('INSERT INTO person_responses (given_in, at, message_id, targets_json) VALUES (?, ?, ?, ?)')
      .run(
        givenIn,
        at,
        'messageId' in what ? what.messageId : null,
        'on' in what ? JSON.stringify(what.on.map(keyed)) : null,
      );
  }

  /** What these messages of theirs were about, unless that was known already. */
  messagesWereAbout(messageIds: readonly string[], on: readonly Target[]): void {
    this.db
      .prepare(
        'UPDATE person_responses SET targets_json = ? WHERE targets_json IS NULL AND message_id IN (SELECT value FROM json_each(?))',
      )
      .run(JSON.stringify(on.map(keyed)), JSON.stringify(messageIds));
  }

  /**
   * The last response they gave there, up to `at`. A message to the majordomo
   * is in its chat too, wherever they wrote it. `on` null: one (`messageId`)
   * nothing is known about yet.
   */
  lastResponse(givenIn: View, at: number): { messageId: string | null; on: Target[] | null } | null {
    const row = this.db
      .prepare(
        "SELECT message_id, targets_json FROM person_responses WHERE at <= @at AND (given_in = @givenIn OR (@givenIn = 'majordomo' AND message_id IS NOT NULL)) ORDER BY at DESC, id DESC LIMIT 1",
      )
      .get({ at, givenIn }) as { message_id: string | null; targets_json: string | null } | undefined;
    if (!row) return null;
    return {
      messageId: row.message_id,
      on: row.targets_json === null ? null : (JSON.parse(row.targets_json) as Target[]),
    };
  }

  /** Whether time of theirs from before `at` waits on the majordomo to say what a message was about. */
  awaitsPlacing(at: number): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM person_time WHERE place = 'held' AND message_id IS NOT NULL AND start_at < ? LIMIT 1",
        )
        .get(at),
    );
  }

  /** Takes out the time these messages claimed that's on nothing yet. */
  takeMessages(messageIds: readonly string[]): Reading[] {
    return this.take("place IN ('held', 'unplaced') AND message_id IN (SELECT value FROM json_each(?))", [
      JSON.stringify(messageIds),
    ]).map(toReading);
  }

  private take(where: string, params: unknown[]): PersonTimeRow[] {
    return this.change(() => {
      const rows = this.db
        .prepare(`SELECT * FROM person_time WHERE ${where} ORDER BY start_at`)
        .all(...params) as PersonTimeRow[];
      const del = this.db.prepare('DELETE FROM person_time WHERE id = ?');
      for (const r of rows) del.run(r.id);
      return rows;
    });
  }

  /**
   * Messages that waited on the majordomo's reply when the app last quit,
   * oldest first: their time did, or (with none of their own) nothing is known
   * about them, which time to come may go by (lastResponse).
   */
  waitingMessages(): string[] {
    return (
      this.db
        .prepare(
          `SELECT message_id FROM (
             SELECT message_id, start_at AS at FROM person_time WHERE place = 'held' AND message_id IS NOT NULL
             UNION ALL
             SELECT message_id, at FROM person_responses AS r
             WHERE message_id IS NOT NULL AND targets_json IS NULL
               AND NOT EXISTS (SELECT 1 FROM person_time WHERE message_id = r.message_id)
           ) GROUP BY message_id ORDER BY MIN(at)`,
        )
        .all() as Array<{ message_id: string }>
    ).map((r) => r.message_id);
  }

  /** Time claimed by nothing yet. */
  held(): Array<[number, number]> {
    return (
      this.db
        .prepare("SELECT start_at, end_at FROM person_time WHERE place = 'held' ORDER BY start_at")
        .all() as PersonTimeRow[]
    ).map((r) => [r.start_at, r.end_at]);
  }

  /** Time per message nothing is known about, oldest first. `askedIn`: the handover that asked about it, if any. */
  unplaced(): Array<{ messageId: string; spans: Array<[number, number]>; askedIn: string | null }> {
    const rows = this.db
      .prepare("SELECT * FROM person_time WHERE place = 'unplaced' ORDER BY start_at")
      .all() as Array<PersonTimeRow & { message_id: string; asked_in: string | null }>;
    // Time added to it since it was asked about doesn't ask again.
    const asked = new Map(rows.flatMap((r) => (r.asked_in ? [[r.message_id, r.asked_in]] : [])));
    return [...spansBy(rows, (r) => r.message_id)].map(([messageId, spans]) => ({
      messageId,
      spans,
      askedIn: asked.get(messageId) ?? null,
    }));
  }

  /** Business Operations time not handed over yet, per client. */
  business(): Array<{ client: string | null; spans: Array<[number, number]> }> {
    const rows = this.db
      .prepare("SELECT * FROM person_time WHERE place = 'business' AND entry_id IS NULL ORDER BY start_at")
      .all() as PersonTimeRow[];
    return [...spansBy(rows, (r) => r.client)].map(([client, spans]) => ({ client, spans }));
  }

  /** Clients there has been Business Operations time for, by name. */
  clients(): string[] {
    return (
      this.db
        .prepare(
          "SELECT DISTINCT client FROM person_time WHERE place = 'business' AND client IS NOT NULL ORDER BY client",
        )
        .all() as Array<{ client: string }>
    ).map((r) => r.client);
  }

  /**
   * Hands over each client's Business Operations time from before its `cuts`
   * entry (the rest is carried forward), as `days` (which the caller worked
   * out from it), and asks about these messages.
   */
  handOver(
    at: number,
    cuts: ReadonlyArray<{ client: string | null; before: number }>,
    days: ClientDay[],
    asks: readonly string[] = [],
  ): BusinessEntry {
    const id = randomUUID();
    this.change(() => {
      this.db
        .prepare('INSERT INTO business_entries (id, created_at, days_json) VALUES (?, ?, ?)')
        .run(id, at, JSON.stringify(days));
      const take = this.db.prepare(
        "UPDATE person_time SET entry_id = ? WHERE place = 'business' AND entry_id IS NULL AND client IS ? AND end_at <= ?",
      );
      for (const c of cuts) take.run(id, c.client, c.before);
      this.db
        .prepare(
          "UPDATE person_time SET asked_in = ? WHERE place = 'unplaced' AND message_id IN (SELECT value FROM json_each(?))",
        )
        .run(id, JSON.stringify(asks));
    });
    return toBusinessEntry(
      this.db.prepare('SELECT * FROM business_entries WHERE id = ?').get(id) as BusinessEntryRow,
    );
  }

  /** Every entry, newest first. */
  entries(limit = 500): BusinessEntry[] {
    return (
      this.db
        .prepare('SELECT * FROM business_entries ORDER BY created_at DESC, rowid DESC LIMIT ?')
        .all(limit) as BusinessEntryRow[]
    ).map(toBusinessEntry);
  }

  /** The majordomo logged the entry's lines (by their number, from 1) on these Harvest entries. Null: no such entry. */
  setHarvestIds(entryId: string, ids: readonly HarvestLine[]): BusinessEntry | null {
    if (!setHarvestIds(this.db, 'business_entries', entryId, ids)) return null;
    return toBusinessEntry(
      this.db.prepare('SELECT * FROM business_entries WHERE id = ?').get(entryId) as BusinessEntryRow,
    );
  }

  markSent(entryId: string, at: number): void {
    this.db
      .prepare('UPDATE business_entries SET sent_at = ? WHERE id = ? AND sent_at IS NULL')
      .run(at, entryId);
  }

  /** Time held on threads with no issue yet (settleThreads), per thread, oldest first. */
  onThreads(): Array<{ threadId: string; spans: Array<[number, number]> }> {
    const rows = this.db
      .prepare("SELECT * FROM person_time WHERE place = 'thread' ORDER BY start_at")
      .all() as Array<PersonTimeRow & { thread_id: string }>;
    return [...spansBy(rows, (r) => r.thread_id)].map(([threadId, spans]) => ({ threadId, spans }));
  }

  /**
   * The thread got an issue (ThreadRepo.setIssue): the person's time on it
   * goes on the issue. Held till now, no run billed it as desk time.
   */
  threadGotIssue(threadId: string, issueId: string): void {
    issueId = issueKey(issueId);
    const where = "place = 'thread' AND thread_id = ?";
    const spans = () => this.take(where, [threadId]).map((r): Span => [r.start_at, r.end_at]);
    const issueTime = new IssueTimeRepo(this.db);
    // Looking back at a done issue isn't rework (as PersonTime.onThread has it).
    if (!issueTime.takesTime(issueId))
      return this.loosening(where, [threadId], () => this.add(spans(), { place: 'loose' }));
    const on = spans();
    if (on.length) issueTime.addPersonTime(issueId, on);
  }

  /**
   * Time on threads that got no issue the day it was spent never will: it's
   * desk time on nothing (rule 7), split among the runs then, unlogged if none.
   * Rows never cross midnight (add), so a day's go whole.
   */
  settleThreads(before: number): void {
    const where = "place = 'thread' AND end_at <= ?";
    this.loosening(where, [before], () => {
      for (const r of this.take(where, [before])) this.add([[r.start_at, r.end_at]], { place: 'loose' });
    });
  }

  /**
   * Runs `change`, which may make the rows `where` picks loose: runs then bill
   * them as desk time, logged ones too (rebillWith). It's billed from the
   * first, with the rows still there, so what bills only moves, never repeats.
   */
  private loosening<T>(where: string, params: unknown[], change: () => T): T {
    const { at } = this.db
      .prepare(`SELECT MIN(start_at) AS at FROM person_time WHERE ${where}`)
      .get(...params) as {
      at: number | null;
    };
    return this.change(() => (at !== null ? rebilled(this.db, at, change) : change()));
  }

  /** Gaps the person said they were at their desk for, overlapping `start`–`end`. */
  deskIn(start: number, end: number): Array<[number, number]> {
    return (
      this.db
        .prepare(
          "SELECT start_at, end_at FROM person_time WHERE place = 'desk' AND start_at < ? AND end_at > ?",
        )
        .all(end, start) as Array<{ start_at: number; end_at: number }>
    ).map((r) => [Math.max(r.start_at, start), Math.min(r.end_at, end)]);
  }

  /**
   * Undoes "I was at my desk" between `start` and `end`. A row there may have
   * joined desk time just outside (add extends a row it touches): that part stays.
   */
  removeDesk(start: number, end: number): void {
    this.change(() => {
      const rows = this.take("place = 'desk' AND start_at < ? AND end_at > ?", [end, start]);
      const outside = rows.flatMap((r) => subtract([[r.start_at, r.end_at]], [[start, end]]));
      this.add(outside, { place: 'desk' });
    });
  }
}

interface QueueRow {
  id: string;
  room_id: string;
  position: number;
  args_json: string;
  queued_at: number;
}

/** Work waiting for space in its room, in order. Positions are kept 1, 2, 3… per room. */
const keyedArgs = (args: QueuedArgs): QueuedArgs =>
  args.issue ? { ...args, issue: keyIssue(args.issue) } : args;

export class WorkQueueRepo {
  constructor(private readonly db: Db) {}

  /** In order, in one room or all (by room, then position). */
  list(roomId?: string): QueuedWork[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM work_queue WHERE (@room IS NULL OR room_id = @room) ORDER BY room_id, position, rowid',
      )
      .all({ room: roomId ?? null }) as QueueRow[];
    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      position: r.position,
      ...queued(JSON.parse(r.args_json) as QueuedArgs),
      queuedAt: r.queued_at,
    }));
  }

  get(id: string): QueuedWork | undefined {
    const row = this.db.prepare('SELECT room_id FROM work_queue WHERE id = ?').get(id) as
      { room_id: string } | undefined;
    return row && this.list(row.room_id).find((q) => q.id === id);
  }

  /** At the end of the room's queue. */
  add(roomId: string, args: QueuedArgs): QueuedWork {
    const id = randomUUID();
    this.db.transaction(() => {
      const { n } = this.db
        .prepare('SELECT COALESCE(MAX(position), 0) AS n FROM work_queue WHERE room_id = ?')
        .get(roomId) as { n: number };
      this.db
        .prepare(
          'INSERT INTO work_queue (id, room_id, position, args_json, queued_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, roomId, n + 1, JSON.stringify(keyedArgs(args)), Date.now());
    })();
    return this.get(id) as QueuedWork;
  }

  /** Returns whether it was there. */
  remove(id: string): boolean {
    const item = this.get(id);
    if (!item) return false;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM work_queue WHERE id = ?').run(id);
      this.renumber(item.roomId);
    })();
    return true;
  }

  /** Puts back work taken out to start that didn't, in its old place. */
  restore(item: QueuedWork): void {
    this.db.transaction(() => {
      const ids = this.list(item.roomId).map((q) => q.id);
      ids.splice(item.position - 1, 0, item.id);
      this.db
        .prepare(
          'INSERT INTO work_queue (id, room_id, position, args_json, queued_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(item.id, item.roomId, 0, JSON.stringify(keyedArgs(item.args)), item.queuedAt);
      this.write(ids);
    })();
  }

  /** Moves it one place up (-1) or down (1) in its room's queue. */
  move(id: string, by: -1 | 1): void {
    const item = this.get(id);
    if (!item) throw new Error('That queued work is gone (started or dropped).');
    const queue = this.list(item.roomId);
    const i = queue.findIndex((q) => q.id === id);
    const j = i + by;
    if (j < 0 || j >= queue.length) return;
    [queue[i], queue[j]] = [queue[j]!, queue[i]!];
    this.db.transaction(() => this.write(queue.map((q) => q.id)))();
  }

  private renumber(roomId: string): void {
    this.write(this.list(roomId).map((q) => q.id));
  }

  private write(ids: string[]): void {
    const stmt = this.db.prepare('UPDATE work_queue SET position = ? WHERE id = ?');
    ids.forEach((id, i) => stmt.run(i + 1, id));
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

const ZERO_TOKENS: TokenTotals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, compactions: 0 };

const addTokens = (a: TokenTotals, b: TokenTotals): TokenTotals => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  compactions: a.compactions + b.compactions,
});

const tokenSum = (t: TokenCounts) => t.input + t.cacheRead + t.cacheWrite + t.output;

export class TokenUseRepo {
  private prunedAt = 0;

  constructor(private readonly db: Db) {}

  /** A turn's tokens, one row per model. Rows past the keep period go, once a day. */
  record(turn: {
    agentId: string;
    engine: EngineId;
    at: number;
    models: ModelTokens[];
    compactions: number;
  }): void {
    // The compactions go on one row: the model that did most of the turn, which ran the session.
    const rows = [...turn.models].sort((a, b) => tokenSum(b) - tokenSum(a));
    if (!rows.length && turn.compactions)
      rows.push({ model: '', input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    const insert = this.db.prepare(
      `INSERT INTO token_use (agent_id, engine, model, at, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, compactions)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.transaction(() => {
      rows.forEach((m, i) =>
        insert.run(
          turn.agentId,
          turn.engine,
          m.model,
          turn.at,
          m.input,
          m.cacheRead,
          m.cacheWrite,
          m.output,
          i === 0 ? turn.compactions : 0,
        ),
      );
    })();
    if (turn.at - this.prunedAt >= DAY_MS) this.prune(turn.at);
  }

  /** Deletes rows older than the keep period. */
  prune(now: number): void {
    this.prunedAt = now;
    this.db.prepare('DELETE FROM token_use WHERE at < ?').run(now - TOKEN_USE_KEEP_DAYS * DAY_MS);
  }

  /** Totals per agent since `weekStart`, and since `todayStart` (both epoch ms). */
  report(todayStart: number, weekStart: number): TokenReport {
    const sums = (col: string) =>
      `SUM(CASE WHEN at >= @today THEN ${col} ELSE 0 END) AS today_${col}, SUM(${col}) AS week_${col}`;
    const cols = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'compactions'];
    const rows = this.db
      .prepare(
        `SELECT t.agent_id, t.engine, a.name, a.role, ${cols.map(sums).join(', ')}
         FROM token_use t LEFT JOIN agents a ON a.id = t.agent_id
         WHERE t.at >= @week
         GROUP BY t.agent_id, t.engine`,
      )
      .all({ today: todayStart, week: weekStart }) as Array<Record<string, unknown>>;
    const totals = (r: Record<string, unknown>, when: 'today' | 'week'): TokenTotals => ({
      input: Number(r[`${when}_input_tokens`]),
      cacheRead: Number(r[`${when}_cache_read_tokens`]),
      cacheWrite: Number(r[`${when}_cache_write_tokens`]),
      output: Number(r[`${when}_output_tokens`]),
      compactions: Number(r[`${when}_compactions`]),
    });
    const agents = rows
      .map((r) => ({
        agentId: r.agent_id as string,
        name: (r.name as string | null) ?? null,
        role: (r.role as 'worker' | 'lead' | null) ?? null,
        engine: r.engine as EngineId,
        today: totals(r, 'today'),
        week: totals(r, 'week'),
      }))
      .sort(
        (a, b) =>
          Number(b.role === 'lead') - Number(a.role === 'lead') || tokenSum(b.week) - tokenSum(a.week),
      );
    return {
      today: agents.reduce((t, a) => addTokens(t, a.today), ZERO_TOKENS),
      week: agents.reduce((t, a) => addTokens(t, a.week), ZERO_TOKENS),
      agents,
    };
  }
}

export interface DevServerRow {
  agentId: string;
  /** The room's dev script is DEV_SCRIPT_NAME. */
  name: string;
  roomId: string;
  pid: number;
  /** Null for a process that needs no port. */
  port: number | null;
  cwd: string;
  startedAt: number;
  /** What it was started as, as a scan shows it: null in rows from before they were kept. */
  executable: string | null;
  commandLine: string | null;
}

/** Agents' processes running now: what a crash would leave behind for the next start to stop. */
export class DevServerRepo {
  constructor(private readonly db: Db) {}

  list(): DevServerRow[] {
    return this.db
      .prepare(
        'SELECT agent_id AS agentId, name, room_id AS roomId, pid, port, cwd, started_at AS startedAt, executable, command_line AS commandLine FROM dev_servers',
      )
      .all() as DevServerRow[];
  }

  put(r: DevServerRow): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO dev_servers (agent_id, name, room_id, pid, port, cwd, started_at, executable, command_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.agentId, r.name, r.roomId, r.pid, r.port, r.cwd, r.startedAt, r.executable, r.commandLine);
  }

  /** The agent's row for that process; with `pid`, only if it's still that process's. */
  remove(agentId: string, name: string, pid?: number): void {
    if (pid === undefined)
      this.db.prepare('DELETE FROM dev_servers WHERE agent_id = ? AND name = ?').run(agentId, name);
    else
      this.db
        .prepare('DELETE FROM dev_servers WHERE agent_id = ? AND name = ? AND pid = ?')
        .run(agentId, name, pid);
  }

  clear(): void {
    this.db.prepare('DELETE FROM dev_servers').run();
  }
}

/** Standby names for new agents, per kind of name (NameStyle.key), oldest first. */
export class NamePoolRepo {
  constructor(private readonly db: Db) {}

  list(style: string): string[] {
    return (
      this.db
        .prepare('SELECT name FROM name_pool WHERE style = ? ORDER BY added_at, rowid')
        .all(style) as Array<{
        name: string;
      }>
    ).map((r) => r.name);
  }

  /** Adds those not already there (case aside); returns how many were. */
  add(style: string, names: string[], at = Date.now()): number {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO name_pool (style, name, added_at) VALUES (?, ?, ?)',
    );
    return this.db.transaction(() => names.reduce((n, name) => n + insert.run(style, name, at).changes, 0))();
  }

  remove(style: string, names: string[]): void {
    const del = this.db.prepare('DELETE FROM name_pool WHERE style = ? AND name = ?');
    this.db.transaction(() => {
      for (const name of names) del.run(style, name);
    })();
  }
}

/**
 * A later step of an issue the person approved, from their words closing a
 * decision: the issue and room are the decision's.
 */
export interface IssueApproval {
  step: ApprovalStep;
  decisionId: string;
  messageId: string;
  createdAt: number;
}

export class ApprovalRepo {
  constructor(private readonly db: Db) {}

  add(rows: Array<Omit<IssueApproval, 'createdAt'>>, at: number): void {
    const insert = this.db.prepare(
      'INSERT INTO issue_approvals (step, decision_id, message_id, created_at) VALUES (?, ?, ?, ?)',
    );
    this.db.transaction(() => {
      for (const r of rows) insert.run(r.step, r.decisionId, r.messageId, at);
    })();
  }

  /** The issue's approvals in the room (by the questions they settled), made at or after `since`, oldest first. */
  list(issueId: string, roomId: string, since: number): IssueApproval[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM issue_approvals a JOIN needs_you n ON n.id = a.decision_id
         WHERE json_extract(n.payload_json, '$.settle.issue.id') = ?
           AND json_extract(n.payload_json, '$.settle.room.id') = ?
           AND a.created_at >= ?
         ORDER BY a.created_at, a.rowid`,
      )
      .all(issueKey(issueId), roomId, since) as Array<{
      step: ApprovalStep;
      decision_id: string;
      message_id: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      step: r.step,
      decisionId: r.decision_id,
      messageId: r.message_id,
      createdAt: r.created_at,
    }));
  }
}

/** How far into an agent's chat the majordomo has been told, or needn't be: it came before the agent's task. */
export interface PassedOn {
  /** The last message of the person's, and the last reply of the agent's. */
  wrote: string | null;
  said: string | null;
  /** The person's answers to what it asked mid-turn since then, which no message of theirs holds. */
  answered: string[];
}

/** Something the majordomo has to be told of an agent's work. */
export interface LeadNews {
  /**
   * How a task ended (or a round of plans), how one reported while its
   * background work ran finished, what its agent said after it ended, or an
   * exchange of the person's with an agent.
   */
  kind: 'report' | 'finished' | 'more' | 'exchange';
  text: string;
  from: string;
  workerIds: string[];
  delegationIds: string[];
  /** What the majordomo's chat says if it can't be told. */
  failed?: string;
}

export type StoredNews = LeadNews & { id: string; createdAt: number };

export class LeadNewsRepo {
  constructor(private readonly db: Db) {}

  add(news: LeadNews): StoredNews {
    const id = randomUUID();
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO lead_news (id, body_json, created_at) VALUES (?, ?, ?)')
      .run(id, JSON.stringify(news), createdAt);
    return { ...news, id, createdAt };
  }

  /** Oldest first. */
  list(): StoredNews[] {
    const rows = this.db.prepare('SELECT * FROM lead_news ORDER BY rowid').all() as Array<{
      id: string;
      body_json: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      ...(JSON.parse(r.body_json) as LeadNews),
      id: r.id,
      createdAt: r.created_at,
    }));
  }

  /** The person has settled what it asks: told again (after a crash, say), it only tells. */
  settled(id: string): void {
    this.db.prepare(`UPDATE lead_news SET body_json = json_remove(body_json, '$.asks') WHERE id = ?`).run(id);
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM lead_news WHERE id = ?').run(id);
  }
}

interface ThreadDbRow {
  id: string;
  issue_id: string | null;
  title: string | null;
  room_id: string | null;
  crew: number;
  bill_client: number;
  created_at: number;
}

const toThread = (r: ThreadDbRow): ThreadRow => ({
  id: r.id,
  issueId: r.issue_id,
  title: r.title,
  roomId: r.room_id,
  crew: r.crew === 1,
  billClient: r.bill_client === 1,
  createdAt: r.created_at,
});

/** Threads (see 031_threads.sql). */
export class ThreadRepo implements IThreadRepo {
  private readonly sql: (sql: string) => Statement;

  constructor(private readonly db: Db) {
    this.sql = statements(db);
  }

  get(id: string): ThreadRow | undefined {
    const row = this.sql(
      'SELECT * FROM threads WHERE id = COALESCE((SELECT into_id FROM thread_merges WHERE from_id = @id), @id)',
    ).get({ id }) as ThreadDbRow | undefined;
    return row && toThread(row);
  }

  private ofIssue(issueId: string): ThreadRow | undefined {
    const row = this.sql('SELECT * FROM threads WHERE issue_id = ?').get(issueKey(issueId)) as
      ThreadDbRow | undefined;
    return row && toThread(row);
  }

  /** The issue's row in `issues`: its title and link as Linear has them now. */
  private keepIssue(issue: IssueRef): void {
    new IssueTimeRepo(this.db).upsertIssue(issue);
  }

  forIssue(issue: IssueRef): ThreadRow {
    issue = keyIssue(issue);
    return this.db.transaction(() => {
      this.keepIssue(issue);
      const had = this.ofIssue(issue.id);
      if (had) return had;
      const id = randomUUID();
      this.sql('INSERT INTO threads (id, issue_id, created_at) VALUES (?, ?, ?)').run(
        id,
        issue.id,
        Date.now(),
      );
      return this.get(id) as ThreadRow;
    })();
  }

  create(input: { title: string; roomId: string | null }): ThreadRow {
    const id = randomUUID();
    this.sql('INSERT INTO threads (id, title, room_id, created_at) VALUES (?, ?, ?, ?)').run(
      id,
      input.title,
      input.roomId,
      Date.now(),
    );
    return this.get(id) as ThreadRow;
  }

  forCrew(roomId: string): ThreadRow {
    return this.db.transaction(() => {
      const had = this.sql('SELECT * FROM threads WHERE crew = 1 AND room_id = ?').get(roomId) as
        ThreadDbRow | undefined;
      if (had) return toThread(had);
      const id = randomUUID();
      this.sql('INSERT INTO threads (id, room_id, crew, created_at) VALUES (?, ?, 1, ?)').run(
        id,
        roomId,
        Date.now(),
      );
      return this.get(id) as ThreadRow;
    })();
  }

  setIssue(threadId: string, issue: IssueRef): ThreadRow {
    issue = keyIssue(issue);
    return this.db.transaction(() => {
      const thread = this.get(threadId);
      if (!thread) throw new Error(`There's no thread ${threadId}.`);
      if (thread.crew) throw new Error(`Thread ${threadId} is a room's crew thread, so it's about no issue.`);
      if (sameIssue(thread.issueId, issue.id)) return thread;
      if (thread.issueId) throw new Error(`Thread ${threadId} is about ${thread.issueId} already.`);
      this.keepIssue(issue);
      new PersonTimeRepo(this.db).threadGotIssue(threadId, issue.id);
      const into = this.ofIssue(issue.id);
      if (!into) {
        this.sql('UPDATE threads SET issue_id = ?, title = NULL, room_id = NULL WHERE id = ?').run(
          issue.id,
          threadId,
        );
        return this.get(threadId) as ThreadRow;
      }
      // Merges into the issue's thread. A message in both stays in it once.
      this.sql('UPDATE needs_you SET thread_id = ? WHERE thread_id = ?').run(into.id, threadId);
      this.sql('UPDATE delegations SET thread_id = ? WHERE thread_id = ?').run(into.id, threadId);
      this.sql('UPDATE OR IGNORE message_links SET thread_id = ? WHERE thread_id = ?').run(into.id, threadId);
      this.sql('DELETE FROM message_links WHERE thread_id = ?').run(threadId);
      this.sql('UPDATE threads SET created_at = MIN(created_at, ?) WHERE id = ?').run(
        thread.createdAt,
        into.id,
      );
      this.sql('INSERT INTO thread_merges (from_id, into_id) VALUES (?, ?)').run(threadId, into.id);
      this.sql('DELETE FROM threads WHERE id = ?').run(threadId);
      return this.get(into.id) as ThreadRow;
    })();
  }

  setBillClient(threadId: string, on: boolean): void {
    this.sql('UPDATE threads SET bill_client = ? WHERE id = ?').run(on ? 1 : 0, threadId);
  }

  list(): ThreadRow[] {
    return (this.sql('SELECT * FROM threads ORDER BY created_at, rowid').all() as ThreadDbRow[]).map(
      toThread,
    );
  }
}

interface AskDbRow {
  id: string;
  agent_id: string;
  thread_id: string;
  kind: AskKind;
  payload_json: string;
  created_at: number;
  resolved_at: number | null;
}

function toAsk(r: AskDbRow): AskRow {
  return {
    ...(JSON.parse(r.payload_json) as Omit<AskPayload, 'kind'>),
    kind: r.kind,
    id: r.id,
    agentId: r.agent_id,
    threadId: r.thread_id,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  } as AskRow;
}

/** An ask's kind, and the rest as needs_you keeps it: its issue keyed, as ApprovalRepo.list finds it. */
function storedAsk(payload: AskPayload): { kind: AskPayload['kind']; json: string } {
  const { kind, ...rest } = payload;
  const settle = 'settle' in rest ? rest.settle : undefined;
  const stored = settle?.issue ? { ...rest, settle: { ...settle, issue: keyIssue(settle.issue) } } : rest;
  return { kind, json: JSON.stringify(stored) };
}

/** needs_you rows, as asks: each in a thread (see 031_threads.sql). */
export class AskRepo implements IAskRepo {
  private readonly sql: (sql: string) => Statement;

  constructor(private readonly db: Db) {
    this.sql = statements(db);
  }

  add(agentId: string, threadId: string, payload: AskPayload, id: string = randomUUID()): AskRow {
    const { kind, json } = storedAsk(payload);
    this.sql(
      'INSERT INTO needs_you (id, agent_id, thread_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, agentId, threadId, kind, json, Date.now());
    return this.get(id) as AskRow;
  }

  get(id: string): AskRow | undefined {
    const row = this.sql('SELECT * FROM needs_you WHERE id = ?').get(id) as AskDbRow | undefined;
    return row && toAsk(row);
  }

  open(): AskRow[] {
    return (
      this.sql(
        'SELECT * FROM needs_you WHERE resolved_at IS NULL ORDER BY created_at, rowid',
      ).all() as AskDbRow[]
    ).map(toAsk);
  }

  inThread(threadId: string): AskRow[] {
    return (
      this.sql('SELECT * FROM needs_you WHERE thread_id = ? ORDER BY created_at, rowid').all(
        threadId,
      ) as AskDbRow[]
    ).map(toAsk);
  }

  lastAt(): Map<string, number> {
    const rows = this.sql(
      'SELECT thread_id AS threadId, MAX(MAX(created_at), COALESCE(MAX(resolved_at), 0)) AS at FROM needs_you GROUP BY thread_id',
    ).all() as Array<{ threadId: string; at: number }>;
    return new Map(rows.map((r) => [r.threadId, r.at]));
  }

  update(id: string, payload: AskPayload): void {
    const { kind, json } = storedAsk(payload);
    this.sql('UPDATE needs_you SET kind = ?, payload_json = ? WHERE id = ?').run(kind, json, id);
  }

  setAnswer(id: string, answer: string | null): void {
    const kinds = ANSWERED_KINDS.map((k) => `'${k}'`).join(', ');
    if (answer === null)
      this.sql(
        `UPDATE needs_you SET payload_json = json_remove(payload_json, '$.answer') WHERE id = ? AND kind IN (${kinds})`,
      ).run(id);
    else
      this.sql(
        `UPDATE needs_you SET payload_json = json_set(payload_json, '$.answer', ?) WHERE id = ? AND kind IN (${kinds})`,
      ).run(answer, id);
  }

  resolve(ids: readonly string[], at: number = Date.now()): number {
    const stmt = this.sql('UPDATE needs_you SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL');
    return this.db.transaction(() => ids.reduce((n, id) => n + stmt.run(at, id).changes, 0))();
  }

  reopen(ids: readonly string[]): void {
    const stmt = this.sql('UPDATE needs_you SET resolved_at = NULL WHERE id = ?');
    this.db.transaction(() => {
      for (const id of ids) stmt.run(id);
    })();
  }
}

interface ThreadLinkDbRow {
  seq: number;
  message_id: string;
  role: ThreadLinkRole;
  thread_id: string | null;
  ask_id: string | null;
  under: string | null;
  part_start: number | null;
  part_end: number | null;
  at: number;
}

const toThreadLink = (r: ThreadLinkDbRow): ThreadLink => ({
  seq: r.seq,
  messageId: r.message_id,
  role: r.role,
  threadId: r.thread_id,
  askId: r.ask_id,
  under: r.under,
  part: r.part_start === null || r.part_end === null ? null : [r.part_start, r.part_end],
  at: r.at,
});

/** message_links, with threads (see 031_threads.sql). */
export class ThreadLinkRepo implements IThreadLinkRepo {
  private readonly sql: (sql: string) => Statement;

  constructor(private readonly db: Db) {
    this.sql = statements(db);
  }

  /** `at` left out: when the message was written (before it waited in a queue), else now. */
  add(link: NewThreadLink): ThreadLink {
    const key = [link.messageId, link.role, link.threadId ?? '', link.askId ?? '', link.under ?? ''];
    return this.db.transaction(() => {
      this.sql(
        `INSERT OR IGNORE INTO message_links (message_id, role, thread_id, ask_id, under, part_start, part_end, at)
           VALUES (@messageId, @role, @threadId, @askId, @under, @start, @end, COALESCE(@at,
             (SELECT COALESCE(json_extract(body_json, '$.queuedAt'), created_at) FROM messages WHERE id = @messageId),
             @now))`,
      ).run({
        messageId: link.messageId,
        role: link.role,
        threadId: link.threadId,
        askId: link.askId,
        under: link.under,
        start: link.part?.[0] ?? null,
        end: link.part?.[1] ?? null,
        at: link.at ?? null,
        now: Date.now(),
      });
      return toThreadLink(
        this.sql(
          `SELECT * FROM message_links WHERE message_id = ? AND role = ?
               AND COALESCE(thread_id, '') = ? AND COALESCE(ask_id, '') = ? AND COALESCE(under, '') = ?`,
        ).get(...key) as ThreadLinkDbRow,
      );
    })();
  }

  removeIn(messageId: string, threadId: string): void {
    this.sql("DELETE FROM message_links WHERE message_id = ? AND role = 'in' AND thread_id = ?").run(
      messageId,
      threadId,
    );
  }

  removeSettles(messageId: string): string[] {
    return (
      this.sql("DELETE FROM message_links WHERE message_id = ? AND role = 'settles' RETURNING ask_id").all(
        messageId,
      ) as Array<{ ask_id: string }>
    ).map((r) => r.ask_id);
  }

  of(messageId: string): ThreadLink[] {
    return (
      this.sql('SELECT * FROM message_links WHERE message_id = ? ORDER BY seq').all(
        messageId,
      ) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  inThread(threadId: string): ThreadLink[] {
    return (
      this.sql(
        `WITH own AS (
             SELECT * FROM message_links
             WHERE thread_id = @threadId OR ask_id IN (SELECT id FROM needs_you WHERE thread_id = @threadId))
           SELECT * FROM own
           UNION
           SELECT * FROM message_links WHERE under IN (SELECT message_id FROM own)
           ORDER BY seq`,
      ).all({ threadId }) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  forAsk(askId: string): ThreadLink[] {
    return (
      this.sql('SELECT * FROM message_links WHERE ask_id = ? ORDER BY seq').all(askId) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  since(seq: number): ThreadLink[] {
    return (
      this.sql('SELECT * FROM message_links WHERE seq > ? ORDER BY seq').all(seq) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  lastSeq(): number {
    const row = this.sql("SELECT seq FROM sqlite_sequence WHERE name = 'message_links'").get() as
      { seq: number } | undefined;
    return row?.seq ?? 0;
  }
}

export interface Repos {
  db: Db;
  threads: ThreadRepo;
  asks: AskRepo;
  threadLinks: ThreadLinkRepo;
  approvals: ApprovalRepo;
  devServers: DevServerRepo;
  delegations: DelegationRepo;
  issueTime: IssueTimeRepo;
  leadNews: LeadNewsRepo;
  personTime: PersonTimeRepo;
  workQueue: WorkQueueRepo;
  namePool: NamePoolRepo;
  rooms: RoomRepo;
  agents: AgentRepo;
  messages: MessageRepo;
  settings: SettingsRepo;
  tokenUse: TokenUseRepo;
}

export function createRepos(db: Db): Repos {
  return {
    db,
    threads: new ThreadRepo(db),
    asks: new AskRepo(db),
    threadLinks: new ThreadLinkRepo(db),
    approvals: new ApprovalRepo(db),
    devServers: new DevServerRepo(db),
    delegations: new DelegationRepo(db),
    issueTime: new IssueTimeRepo(db),
    leadNews: new LeadNewsRepo(db),
    personTime: new PersonTimeRepo(db),
    workQueue: new WorkQueueRepo(db),
    namePool: new NamePoolRepo(db),
    rooms: new RoomRepo(db),
    agents: new AgentRepo(db),
    messages: new MessageRepo(db),
    settings: new SettingsRepo(db),
    tokenUse: new TokenUseRepo(db),
  };
}
