// The only module that runs SQL. Everything else goes through these repositories.

import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { backUp } from './backup';
import { backfillThreads } from './threads-backfill';
import { JOIN_MS, stretches, subtract, type Span } from '../time/spans';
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
  type LinkRole,
  type LinkTarget,
  type MessageLink,
  type Decision,
  type NeedsYouItem,
  type NeedsYouKind,
  type NeedsYouPayload,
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
} from '../../shared/models';
import type {
  AskKind,
  AskPayload,
  AskRow,
  NewThreadLink,
  ThreadLink,
  ThreadLinkRole,
  ThreadRow,
} from '../../shared/threads';
import type { IAskRepo, IThreadLinkRepo, IThreadRepo } from '../threads/types';

type Db = Database.Database;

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
    migrate(db, inMemory ? {} : { backUp: (m) => backUp(db, file, m) });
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

/** Changes to stored data that SQL alone can't make, each in its migration (at its step line). */
const STEPS: Record<string, (db: Db) => void> = {
  [THREADS_MIGRATION]: (db) => backfillThreads(db),
};

/** Which majordomo error the person dismissed (its message id), in settings: ThreadPeers.dismissError. */
export const DISMISSED_ERROR_KEY = 'dismissedMajordomoError';

export interface MigrateOptions {
  /**
   * Backs the database up before a migration with the backup line, unless
   * it's new (nothing to lose). Throwing stops the migration: nothing runs.
   */
  backUp?: (migration: string) => void;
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
    if (m.sql.includes(BACK_UP) && applied.size > 0) opts.backUp?.(m.name);
    const step = STEPS[m.name];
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
          step?.(db);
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
   * room's agents, who go with it. Their asks elsewhere stay, closed, as what
   * was asked: nobody is left to answer them.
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
        input.helperFor ?? null,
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
  constructor(private readonly db: Db) {}

  list(agentId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE agent_id = ? ORDER BY created_at, rowid')
      .all(agentId) as MessageRow[];
    return rows.map(toMessage);
  }

  /**
   * Everything since the agent's last turn that ended: the turn it's on, also as
   * that one's turn_end event comes (stored after it). `ended`: its end is stored
   * already, so the turn is the one before that.
   */
  thisTurn(agentId: string, ended = false): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE agent_id = @agentId AND rowid > COALESCE((
           SELECT rowid FROM messages WHERE agent_id = @agentId
             AND json_extract(body_json, '$.type') = 'turn_end'
           ORDER BY rowid DESC LIMIT 1 OFFSET @skip), 0)
         ORDER BY rowid`,
      )
      .all({ agentId, skip: ended ? 1 : 0 }) as MessageRow[];
    return rows.map(toMessage);
  }

  get(id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row && toMessage(row);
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
    const rows = this.db
      .prepare(
        `SELECT * FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, opts.limit) as MessageRow[];
    return rows.map(toMessage);
  }

  /**
   * An agent's latest message of a kind, without loading its chat. `roomId`:
   * only a reply about that room (the majordomo's tell_papa messages). `seq`
   * grows with each message stored, so it orders two within one millisecond.
   */
  latest(
    agentId: string,
    kind: 'reply' | 'said' | 'sent' | 'fromPerson',
    roomId?: string,
  ): (ChatMessage & { seq: number }) | undefined {
    const type = "json_extract(body_json, '$.type')";
    const which = {
      reply: `${type} = 'assistant'`,
      said: `${type} IN ('user', 'assistant')`,
      sent: `${type} = 'user'`,
      fromPerson: `${type} = 'user' AND COALESCE(json_extract(body_json, '$.from'), '') = ''`,
    }[kind];
    const room = roomId === undefined ? '' : " AND json_extract(body_json, '$.roomId') = ?";
    const row = this.db
      .prepare(
        `SELECT rowid AS seq, * FROM messages WHERE agent_id = ? AND ${which}${room} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(agentId, ...(roomId === undefined ? [] : [roomId])) as (MessageRow & { seq: number }) | undefined;
    return row && { ...toMessage(row), seq: row.seq };
  }

  /** Where a message stands among all stored (`latest`'s seq); 0 for none. */
  seq(id: string | null): number {
    const row = this.db.prepare('SELECT rowid AS seq FROM messages WHERE id = ?').get(id) as
      { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** The agent's last turn to end: how, and its seq (see latest). */
  lastTurnEnd(agentId: string): { result: TurnResult; seq: number } | undefined {
    return this.db
      .prepare(
        `SELECT json_extract(body_json, '$.result') AS result, rowid AS seq FROM messages
         WHERE agent_id = ? AND json_extract(body_json, '$.type') = 'turn_end' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(agentId) as { result: TurnResult; seq: number } | undefined;
  }

  /** What the person wrote to the agent after the message with this seq. */
  fromPersonAfter(agentId: string, seq: number): Array<{ id: string; text: string }> {
    return this.db
      .prepare(
        `SELECT id, json_extract(body_json, '$.text') AS text FROM messages
         WHERE agent_id = @agentId AND json_extract(body_json, '$.type') = 'user'
           AND COALESCE(json_extract(body_json, '$.from'), '') = ''
           AND rowid > @seq
         ORDER BY rowid`,
      )
      .all({ agentId, seq }) as Array<{ id: string; text: string }>;
  }

  /** Whether the message was the last its agent had been sent by then, by anyone: what it was on. */
  lastSentBy(id: string, at: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM messages m WHERE m.id = ? AND NOT EXISTS (
           SELECT 1 FROM messages x WHERE x.agent_id = m.agent_id AND x.rowid > m.rowid
             AND x.created_at >= m.created_at AND x.created_at <= ? AND json_extract(x.body_json, '$.type') = 'user')`,
      )
      .get(id, at);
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
    this.db
      .prepare('INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(msg.id, agentId, msg.role, JSON.stringify(body), msg.createdAt);
    return msg;
  }

  updateBody(id: string, body: MessageBody): void {
    this.db
      .prepare('UPDATE messages SET role = ?, body_json = ? WHERE id = ?')
      .run(roleForBody(body), JSON.stringify(body), id);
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
        input.issue ? JSON.stringify(input.issue) : null,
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
      .get(issueId, roomId) as DelegationRow | undefined;
    return row && toDelegation(row);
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
      .run(JSON.stringify(issue), draft);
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

interface NeedsYouRow {
  id: string;
  agent_id: string;
  kind: NeedsYouKind;
  payload_json: string;
  created_at: number;
  resolved_at: number | null;
}

function toNeedsYou(r: NeedsYouRow): NeedsYouItem {
  const payload = JSON.parse(r.payload_json) as Omit<NeedsYouPayload, 'kind'>;
  return {
    ...payload,
    kind: r.kind,
    id: r.id,
    agentId: r.agent_id,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  } as NeedsYouItem;
}

export class NeedsYouRepo {
  constructor(private readonly db: Db) {}

  add(agentId: string, payload: NeedsYouPayload, id: string = randomUUID()): NeedsYouItem {
    const { kind, ...rest } = payload;
    this.db
      .prepare('INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, agentId, kind, JSON.stringify(rest), Date.now());
    return this.get(id) as NeedsYouItem;
  }

  get(id: string): NeedsYouItem | undefined {
    const row = this.db.prepare('SELECT * FROM needs_you WHERE id = ?').get(id) as NeedsYouRow | undefined;
    return row && toNeedsYou(row);
  }

  /** Open items, oldest first. */
  open(): NeedsYouItem[] {
    return (
      this.db
        .prepare('SELECT * FROM needs_you WHERE resolved_at IS NULL ORDER BY created_at, rowid')
        .all() as NeedsYouRow[]
    ).map(toNeedsYou);
  }

  /** Changes an open item's agent and what it says. */
  update(id: string, agentId: string, payload: NeedsYouPayload): void {
    const { kind, ...rest } = payload;
    this.db
      .prepare(
        'UPDATE needs_you SET agent_id = ?, kind = ?, payload_json = ? WHERE id = ? AND resolved_at IS NULL',
      )
      .run(agentId, kind, JSON.stringify(rest), id);
  }

  /** Keeps the person's answer on an open question, as they're about to resolve it. */
  setAnswer(id: string, answer: string): void {
    this.db
      .prepare(
        `UPDATE needs_you SET payload_json = json_set(payload_json, '$.answer', ?)
         WHERE id = ? AND kind = 'question' AND resolved_at IS NULL`,
      )
      .run(answer, id);
  }

  /** The agent's questions the person answered, oldest answer first. */
  answered(agentId: string): Array<NeedsYouItem & { kind: 'question'; answer: string; resolvedAt: number }> {
    return (
      this.db
        .prepare(
          `SELECT * FROM needs_you
           WHERE agent_id = ? AND kind = 'question' AND resolved_at IS NOT NULL
             AND json_extract(payload_json, '$.answer') IS NOT NULL
           ORDER BY resolved_at, rowid`,
        )
        .all(agentId) as NeedsYouRow[]
    ).map(toNeedsYou) as Array<NeedsYouItem & { kind: 'question'; answer: string; resolvedAt: number }>;
  }

  /**
   * Opens cards again that a message cleared, as it never went. Not a decision
   * (one stays open until it's settled), nor a finish a later one has replaced.
   */
  reopen(ids: string[]): void {
    const stmt = this.db.prepare(
      `UPDATE needs_you SET resolved_at = NULL WHERE id = ? AND kind IN ('done', 'error', 'permission')
         AND NOT (kind = 'done' AND EXISTS (SELECT 1 FROM needs_you n WHERE n.agent_id = needs_you.agent_id
           AND n.kind = 'done' AND n.resolved_at IS NULL AND n.rowid > needs_you.rowid))`,
    );
    for (const id of ids) stmt.run(id);
  }

  /** Resolves items; returns how many were open. */
  resolve(ids: string[]): number {
    const stmt = this.db.prepare('UPDATE needs_you SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL');
    let n = 0;
    const now = Date.now();
    for (const id of ids) n += stmt.run(now, id).changes;
    return n;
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
});

interface AwayRow {
  id: string;
  start_at: number;
  end_at: number;
  answered_at: number | null;
}

type ActivityRow = { source: TimeSource | null; start_at: number; end_at: number; exact: 0 | 1 };

export interface OpenTime {
  spans: Array<[number, number]>;
  exactSpans: Array<[number, number]>;
  uatSpans: Span[];
  awaySpans: Array<[number, number]>;
  adjustMs: number;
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

/** A time the person was away from the app (ME-152). */
export interface AwayRecord {
  id: string;
  startAt: number;
  endAt: number;
  answeredAt: number | null;
}

const toAway = (r: AwayRow): AwayRecord => ({
  id: r.id,
  startAt: r.start_at,
  endAt: r.end_at,
  answeredAt: r.answered_at,
});

/** An issue the app keeps time for. */
export type KnownIssue = IssueRef & { waitingSince: number | null; project: string | null };

/** An issue with time not logged yet, or waiting on the person. */
const OPEN_ISSUE =
  'waiting_since IS NOT NULL OR EXISTS (SELECT 1 FROM issue_time t WHERE t.issue_id = issues.id AND t.entry_id IS NULL)';

/** Time per Linear issue. Rows with no entry are the time not yet logged. */
export class IssueTimeRepo {
  constructor(private readonly db: Db) {}

  /** The title can change in Linear after the issue is first seen. */
  upsertIssue(issue: IssueRef): void {
    this.db
      .prepare(
        'INSERT INTO issues (id, title, url) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, url = excluded.url',
      )
      .run(issue.id, issue.title, issue.url);
  }

  issue(id: string): KnownIssue | undefined {
    return this.issues([id]).get(id);
  }

  /** Those of these issues the app keeps, in one query. */
  issues(ids: readonly string[]): Map<string, KnownIssue> {
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare('SELECT * FROM issues WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as IssueRow[];
    return new Map(rows.map((r) => [r.id, toIssue(r)]));
  }

  /** Issues with time not yet logged, or waiting on the person. */
  openIssues(): KnownIssue[] {
    return (this.db.prepare(`SELECT * FROM issues WHERE ${OPEN_ISSUE} ORDER BY id`).all() as IssueRow[]).map(
      toIssue,
    );
  }

  isOpen(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM issues WHERE id = ? AND (${OPEN_ISSUE})`).get(id));
  }

  /**
   * Linear told these issues' projects at `at` (null: it's in none). Only issues
   * the app keeps are saved; the window's word is never taken for one.
   */
  setProjects(list: ReadonlyArray<{ id: string; project: string | null }>, at: number): void {
    const stmt = this.db.prepare('UPDATE issues SET project = ?, project_at = ? WHERE id = ?');
    this.db.transaction(() => {
      for (const i of list) stmt.run(i.project, at, i.id);
    })();
  }

  /** Of these issues the app keeps, those whose project Linear hasn't told since `before` (or ever), oldest told first. */
  projectsDue(ids: readonly string[], before: number): string[] {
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
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare(
        'SELECT issue_id, MAX(completed_at) AS at FROM issue_entries WHERE issue_id IN (SELECT value FROM json_each(?)) GROUP BY issue_id',
      )
      .all(JSON.stringify(ids)) as Array<{ issue_id: string; at: number }>;
    return new Map(rows.map((r) => [r.issue_id, r.at]));
  }

  setWaiting(id: string, since: number | null): void {
    this.db.prepare('UPDATE issues SET waiting_since = ? WHERE id = ?').run(since, id);
  }

  /**
   * An agent's work; joined onto the latest row of agents' when close enough.
   * `waitingAgent`: that agent only waited then, in rows of its own, which may
   * have to come off again (removeWaiting).
   */
  addAgentTime(issueId: string, start: number, end: number, waitingAgent: string | null = null): void {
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
  open(issueId: string): OpenTime {
    return this.openOf([issueId]).get(issueId)!;
  }

  /** `open` for each of these issues, in one query: the Time tab and each time away's offers need many at once. */
  openOf(ids: readonly string[]): Map<string, OpenTime> {
    const rows = ids.length
      ? (this.db
          .prepare(
            'SELECT issue_id, kind, source, start_at, end_at, exact, adjust_ms FROM issue_time WHERE issue_id IN (SELECT value FROM json_each(?)) AND entry_id IS NULL',
          )
          .all(JSON.stringify(ids)) as Array<
          ActivityRow & { issue_id: string; kind: string; adjust_ms: number }
        >)
      : [];
    const of = byIssue(rows);
    return new Map(
      ids.map((id) => {
        const r = of.get(id) ?? [];
        return [
          id,
          {
            ...bySource(r.filter((x) => x.kind === 'activity')),
            adjustMs: r.reduce((t, x) => t + (x.kind === 'manual' ? x.adjust_ms : 0), 0),
          },
        ];
      }),
    );
  }

  /** All the issue's activity, logged or not: what it has counted at any point. */
  allActivity(issueId: string): AllActivity {
    return this.allActivityOf([issueId]).get(issueId)!;
  }

  /** `allActivity` for each of these issues, in one query. */
  allActivityOf(ids: readonly string[]): Map<string, AllActivity> {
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
  personTimeIn(start: number, end: number): Array<[number, number]> {
    return (
      this.db
        .prepare(
          `SELECT start_at, end_at FROM issue_time
             WHERE kind = 'activity' AND (source IN ('away', 'uat') OR exact = 1) AND start_at < ? AND end_at > ?
           UNION ALL SELECT start_at, end_at FROM person_time WHERE start_at < ? AND end_at > ?`,
        )
        .all(end, start, end, start) as Array<{ start_at: number; end_at: number }>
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

  answerAway(id: string, at: number): void {
    this.db.prepare('UPDATE time_away SET answered_at = ? WHERE id = ? AND answered_at IS NULL').run(at, id);
  }

  /** Time away counted on the issue: rows of their own (not joined onto others), so Undo can find them. */
  addAwayTime(issueId: string, spans: ReadonlyArray<readonly [number, number]>): void {
    const insert = this.db.prepare(
      "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source) VALUES (?, 'activity', ?, ?, 'away')",
    );
    this.db.transaction(() => {
      for (const [s, e] of spans) insert.run(issueId, s, e);
    })();
  }

  /** Undoes time away counted on the issue between `start` and `end`, unless it's been logged. */
  uncountAway(issueId: string, start: number, end: number): void {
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

  /** The issue is done: its open time becomes an entry. */
  complete(issueId: string, at: number, days: DayTime[]): IssueEntry {
    const id = randomUUID();
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO issue_entries (id, issue_id, completed_at, days_json) VALUES (?, ?, ?, ?)')
        .run(id, issueId, at, JSON.stringify(days));
      this.db
        .prepare('UPDATE issue_time SET entry_id = ? WHERE issue_id = ? AND entry_id IS NULL')
        .run(id, issueId);
    })();
    return toEntry(this.db.prepare('SELECT * FROM issue_entries WHERE id = ?').get(id) as EntryRow);
  }

  /** Every entry, newest first. */
  entries(limit = 500): IssueEntry[] {
    return (
      this.db
        .prepare('SELECT * FROM issue_entries ORDER BY completed_at DESC, rowid DESC LIMIT ?')
        .all(limit) as EntryRow[]
    ).map(toEntry);
  }

  /** Entries the majordomo hasn't been handed yet, oldest first. */
  unsent(): IssueEntry[] {
    return (
      this.db
        .prepare('SELECT * FROM issue_entries WHERE sent_at IS NULL ORDER BY completed_at, rowid')
        .all() as EntryRow[]
    ).map(toEntry);
  }

  lastCompletedAt(issueId: string): number | null {
    return this.loggedAt([issueId]).get(issueId) ?? null;
  }

  markSent(id: string, at: number): void {
    this.db.prepare('UPDATE issue_entries SET sent_at = ? WHERE id = ? AND sent_at IS NULL').run(at, id);
  }

  /** "Stop counting": the issue isn't in flight until it's handed out again. */
  release(issue: IssueRef, at: number): void {
    this.upsertIssue(issue);
    this.db.prepare('UPDATE issues SET released_at = ? WHERE id = ?').run(at, issue.id);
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

/** Where the person's time that's on no issue is (see 024_person_time.sql). */
export type OffIssue =
  | ({ place: 'held'; messageId: string | null } & ReadIn)
  | ({ place: 'unplaced'; messageId: string } & ReadIn)
  | { place: 'business'; client: string | null };

/** The person's time in the app that isn't on an issue. */
export class PersonTimeRepo {
  constructor(private readonly db: Db) {}

  /** Runs `fn` as one change: time taken from one place is never lost before it's in the next. */
  change<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  add(spans: ReadonlyArray<readonly [number, number]>, to: OffIssue): void {
    const { client } = to;
    const { seenIn, left, messageId } =
      to.place === 'business' ? { seenIn: null, left: false, messageId: null } : to;
    const wasLeft = left ? 1 : 0;
    const touching = this.db.prepare(
      'SELECT id, start_at FROM person_time WHERE end_at = ? AND place = ? AND client IS ? AND seen_in IS ? AND was_left = ? AND message_id IS ? AND entry_id IS NULL ORDER BY id DESC LIMIT 1',
    );
    const extend = this.db.prepare('UPDATE person_time SET end_at = ? WHERE id = ?');
    const insert = this.db.prepare(
      'INSERT INTO person_time (start_at, end_at, place, client, seen_in, was_left, message_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.change(() => {
      for (const [start, end] of spans) {
        for (let s = start; s < end;) {
          // Each day's is handed over on its own, so a row never crosses midnight.
          const e = Math.min(end, midnight(s, 1));
          const last = touching.get(s, to.place, client, seenIn, wasLeft, messageId) as
            { id: number; start_at: number } | undefined;
          if (last && midnight(last.start_at) === midnight(s)) extend.run(e, last.id);
          else insert.run(s, e, to.place, client, seenIn, wasLeft, messageId);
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
    return this.take("place = 'held' AND message_id IS NULL AND was_left = 1 AND end_at <= ?", [upTo]).map(
      toReading,
    );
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
        'on' in what ? JSON.stringify(what.on) : null,
      );
  }

  /** What these messages of theirs were about, unless that was known already. */
  messagesWereAbout(messageIds: readonly string[], on: readonly Target[]): void {
    this.db
      .prepare(
        'UPDATE person_responses SET targets_json = ? WHERE targets_json IS NULL AND message_id IN (SELECT value FROM json_each(?))',
      )
      .run(JSON.stringify(on), JSON.stringify(messageIds));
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
   * Hands over the Business Operations time from before `before`, as `days`
   * (which the caller worked out from it), and asks about these messages.
   */
  handOver(at: number, before: number, days: ClientDay[], asks: readonly string[] = []): BusinessEntry {
    const id = randomUUID();
    this.change(() => {
      this.db
        .prepare('INSERT INTO business_entries (id, created_at, days_json) VALUES (?, ?, ?)')
        .run(id, at, JSON.stringify(days));
      this.db
        .prepare(
          "UPDATE person_time SET entry_id = ? WHERE place = 'business' AND entry_id IS NULL AND end_at <= ?",
        )
        .run(id, before);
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

  markSent(entryId: string, at: number): void {
    this.db
      .prepare('UPDATE business_entries SET sent_at = ? WHERE id = ? AND sent_at IS NULL')
      .run(at, entryId);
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
        .run(id, roomId, n + 1, JSON.stringify(args), Date.now());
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
        .run(item.id, item.roomId, 0, JSON.stringify(item.args), item.queuedAt);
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
      .all(issueId, roomId, since) as Array<{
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

interface MessageLinkRow {
  seq: number;
  message_id: string;
  role: LinkRole;
  decision_id: string | null;
  room_id: string | null;
  at: number;
}

/** What each message in the majordomo's chat is about, as recorded (see 026_message_links.sql). */
export class MessageLinkRepo {
  constructor(private readonly db: Db) {}

  /** Once each: adding the same link again keeps the first. */
  add(messageId: string, role: LinkRole, to: LinkTarget): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO message_links (message_id, role, decision_id, room_id, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(messageId, role, to.decisionId ?? null, to.roomId ?? null, Date.now());
  }

  /** Adds the link, as the latest even if it was there before. */
  renew(messageId: string, role: LinkRole, to: { decisionId: string }): void {
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM message_links WHERE message_id = ? AND role = ? AND decision_id = ?')
        .run(messageId, role, to.decisionId);
      this.add(messageId, role, to);
    })();
  }

  /** What the message is about now, in place of what was said before. */
  setAbout(messageId: string, to: LinkTarget[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM message_links WHERE message_id = ? AND role = 'about'").run(messageId);
      for (const t of to) this.add(messageId, 'about', t);
    })();
  }

  /** The links of every message in the agent's chat, and of its questions' answers, in the order they were made. */
  forAgent(agentId: string): MessageLink[] {
    return this.query('COALESCE(m.agent_id, q.agent_id) = ?', agentId);
  }

  of(messageId: string): MessageLink[] {
    return this.query('l.message_id = ?', messageId);
  }

  /**
   * A decision's room is read from it rather than kept twice. An answer that
   * never went (its message is an unsent note now) answers nothing. What cleared
   * any other card isn't about a decision, so it's left out (see cleared).
   */
  private query(where: string, param: string): MessageLink[] {
    const rows = this.db
      .prepare(
        `SELECT l.rowid AS seq, l.message_id, l.role, l.decision_id,
           COALESCE(l.room_id, json_extract(d.payload_json, '$.room.id')) AS room_id,
           COALESCE(json_extract(m.body_json, '$.queuedAt'), m.created_at, q.resolved_at, l.created_at) AS at
         FROM message_links l
         LEFT JOIN messages m ON m.id = l.message_id
         LEFT JOIN needs_you q ON q.id = l.message_id
         LEFT JOIN needs_you d ON d.id = l.decision_id
         WHERE ${where} AND json_extract(m.body_json, '$.unsent') IS NULL
           AND (l.role <> 'answers' OR d.id IS NULL OR d.kind = 'decision')
         ORDER BY l.rowid`,
      )
      .all(param) as MessageLinkRow[];
    return rows.map((r) => ({
      seq: r.seq,
      messageId: r.message_id,
      role: r.role,
      decisionId: r.decision_id,
      roomId: r.room_id,
      at: r.at,
    }));
  }

  /** The decision the message answers from its Needs-you card, if it does. */
  answering(messageId: string): string | undefined {
    return this.answered(messageId, "d.kind = 'decision'")[0];
  }

  /** The other Needs-you cards the person's message cleared: a reply, its errors, a question left unanswered. */
  cleared(messageId: string): string[] {
    return this.answered(messageId, "d.kind <> 'decision'");
  }

  private answered(messageId: string, which: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT l.decision_id AS id FROM message_links l JOIN needs_you d ON d.id = l.decision_id
         WHERE l.message_id = ? AND l.role = 'answers' AND ${which} ORDER BY l.rowid`,
      )
      .all(messageId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** The latest message that asked the decision, and when the person could first see it ask. */
  asked(decisionId: string): { messageId: string; at: number; seq: number } | undefined {
    return this.db
      .prepare(
        `SELECT message_id AS messageId, created_at AS at, rowid AS seq FROM message_links
         WHERE decision_id = ? AND role IN ('asks', 'updates') ORDER BY rowid DESC LIMIT 1`,
      )
      .get(decisionId) as { messageId: string; at: number; seq: number } | undefined;
  }

  /** When the person last replied to each open decision since it was last asked (see replies). */
  answeredAt(): Map<string, number> {
    return new Map([...this.replies()].map(([id, r]) => [id, r.at]));
  }

  /**
   * The person's replies to each open decision since it was last asked: from its
   * card, in a message the majordomo said is about it, or in one to the agent
   * working on it. `at`: when they wrote the last of them; `seq`: the last link
   * that made one; `to`: the agent that one was written to.
   */
  replies(): Map<string, { at: number; seq: number; to: string }> {
    const rows = this.db
      .prepare(
        `SELECT r.*, COALESCE(lm.agent_id, lq.agent_id) AS "to" FROM (
         SELECT l.decision_id AS decision, MAX(l.rowid) AS seq,
           MAX(COALESCE(json_extract(m.body_json, '$.queuedAt'), m.created_at, q.resolved_at)) AS at
         FROM message_links l
         JOIN needs_you d ON d.id = l.decision_id AND d.resolved_at IS NULL
         LEFT JOIN messages m ON m.id = l.message_id
         LEFT JOIN needs_you q ON q.id = l.message_id
         WHERE l.role IN ('answers', 'about') AND json_extract(m.body_json, '$.unsent') IS NULL
           AND COALESCE(m.id, q.id) IS NOT NULL
           AND l.rowid > COALESCE((SELECT MAX(a.rowid) FROM message_links a
             WHERE a.decision_id = l.decision_id AND a.role IN ('asks', 'updates')), 0)
         GROUP BY l.decision_id) r
         JOIN message_links last ON last.rowid = r.seq
         LEFT JOIN messages lm ON lm.id = last.message_id
         LEFT JOIN needs_you lq ON lq.id = last.message_id`,
      )
      .all() as Array<{ decision: string; at: number; seq: number; to: string }>;
    return new Map(rows.map(({ decision, ...r }) => [decision, r]));
  }

  /** The seq of the last link made, 0 for none. */
  lastSeq(): number {
    return (
      this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS seq FROM message_links').get() as { seq: number }
    ).seq;
  }

  /** The decisions the person's message replies to: from its card, or as the majordomo said. */
  repliesTo(messageId: string): string[] {
    return this.of(messageId).flatMap((l) =>
      l.decisionId && (l.role === 'answers' || l.role === 'about') ? [l.decisionId] : [],
    );
  }

  /**
   * What was said about the decision, oldest first: each message that asked it,
   * and the person's replies. An answer of theirs to a question of the
   * majordomo's (ask_papa) reads as a message they wrote, and a question they
   * hadn't answered when its turn ended as one the majordomo wrote (the call's
   * card asked it). Not what never went. What first asked it comes first, even if
   * they answered the agent whose question it is before the majordomo asked it.
   */
  thread(decisionId: string): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT l.message_id AS id, COALESCE(m.agent_id, q.agent_id) AS agent_id, COALESCE(m.role, 'user') AS role,
           COALESCE(m.body_json, json_object('type', 'user', 'text', json_extract(q.payload_json, '$.answer'))) AS body_json,
           COALESCE(m.created_at, q.resolved_at) AS created_at
         FROM (SELECT message_id, MIN(rowid) AS seq FROM message_links WHERE decision_id = @decisionId GROUP BY message_id) l
         LEFT JOIN messages m ON m.id = l.message_id
         LEFT JOIN needs_you q ON q.id = l.message_id AND json_extract(q.payload_json, '$.answer') IS NOT NULL
         WHERE COALESCE(m.id, q.id) IS NOT NULL AND json_extract(m.body_json, '$.unsent') IS NULL
         ORDER BY l.seq = (SELECT MIN(rowid) FROM message_links WHERE decision_id = @decisionId AND role = 'asks') DESC,
           created_at, m.rowid, l.seq`,
      )
      .all({ decisionId }) as MessageRow[];
    return rows.map(toMessage).map((m): ChatMessage => {
      if (m.body.type !== 'tool') return m;
      const { question } = (m.body.input ?? {}) as { question?: unknown };
      const body = { type: 'assistant' as const, text: typeof question === 'string' ? question : '' };
      return { ...m, role: roleForBody(body), body };
    });
  }

  /**
   * The person's latest answer to each open card that never went (an unsent
   * note), unless a reply of theirs that did go entered the chat after it. Not by the links' order, as what a message is about may be said much later.
   */
  unsentAnswers(): Map<string, ChatMessage> {
    const rows = this.db
      .prepare(
        `SELECT m.*, l.decision_id FROM message_links l
         JOIN messages m ON m.id = l.message_id
         JOIN needs_you d ON d.id = l.decision_id AND d.resolved_at IS NULL
         WHERE l.role = 'answers' AND json_extract(m.body_json, '$.unsent') IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM message_links r
             LEFT JOIN messages rm ON rm.id = r.message_id
             LEFT JOIN needs_you q ON q.id = r.message_id
             WHERE r.decision_id = l.decision_id AND r.role IN ('answers', 'about')
               AND json_extract(rm.body_json, '$.unsent') IS NULL
               AND (COALESCE(rm.created_at, q.resolved_at), COALESCE(rm.rowid, 0)) > (m.created_at, m.rowid))
         ORDER BY m.created_at, m.rowid`,
      )
      .all() as Array<MessageRow & { decision_id: string }>;
    return new Map(rows.map((r) => [r.decision_id, toMessage(r)]));
  }

  /** When links began to be kept: what an earlier message was about isn't known. */
  since(): number {
    return (
      this.db
        .prepare("SELECT applied_at AS at FROM schema_migrations WHERE name = '026_message_links.sql'")
        .get() as { at: number }
    ).at;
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
  /** What it leaves to the person, the decision that asks them, and the last they'd written to the agent by then. */
  asks?: { id: string; decision: Decision; wrote: string | null };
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
  created_at: number;
}

const toThread = (r: ThreadDbRow): ThreadRow => ({
  id: r.id,
  issueId: r.issue_id,
  title: r.title,
  roomId: r.room_id,
  crew: r.crew === 1,
  createdAt: r.created_at,
});

/** Threads (see 031_threads.sql). */
export class ThreadRepo implements IThreadRepo {
  constructor(private readonly db: Db) {}

  get(id: string): ThreadRow | undefined {
    const row = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as ThreadDbRow | undefined;
    return row && toThread(row);
  }

  private ofIssue(issueId: string): ThreadRow | undefined {
    const row = this.db.prepare('SELECT * FROM threads WHERE issue_id = ?').get(issueId) as
      ThreadDbRow | undefined;
    return row && toThread(row);
  }

  /** The issue's row in `issues`: its title and link as Linear has them now. */
  private keepIssue(issue: IssueRef): void {
    new IssueTimeRepo(this.db).upsertIssue(issue);
  }

  forIssue(issue: IssueRef): ThreadRow {
    return this.db.transaction(() => {
      this.keepIssue(issue);
      const had = this.ofIssue(issue.id);
      if (had) return had;
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO threads (id, issue_id, created_at) VALUES (?, ?, ?)')
        .run(id, issue.id, Date.now());
      return this.get(id) as ThreadRow;
    })();
  }

  create(input: { title: string; roomId: string | null }): ThreadRow {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO threads (id, title, room_id, created_at) VALUES (?, ?, ?, ?)')
      .run(id, input.title, input.roomId, Date.now());
    return this.get(id) as ThreadRow;
  }

  forCrew(roomId: string): ThreadRow {
    return this.db.transaction(() => {
      const had = this.db.prepare('SELECT * FROM threads WHERE crew = 1 AND room_id = ?').get(roomId) as
        ThreadDbRow | undefined;
      if (had) return toThread(had);
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO threads (id, room_id, crew, created_at) VALUES (?, ?, 1, ?)')
        .run(id, roomId, Date.now());
      return this.get(id) as ThreadRow;
    })();
  }

  setIssue(threadId: string, issue: IssueRef): ThreadRow {
    return this.db.transaction(() => {
      const thread = this.get(threadId);
      if (!thread) throw new Error(`There's no thread ${threadId}.`);
      if (thread.crew) throw new Error(`Thread ${threadId} is a room's crew thread, so it's about no issue.`);
      if (thread.issueId === issue.id) return thread;
      if (thread.issueId) throw new Error(`Thread ${threadId} is about ${thread.issueId} already.`);
      this.keepIssue(issue);
      const into = this.ofIssue(issue.id);
      if (!into) {
        this.db
          .prepare('UPDATE threads SET issue_id = ?, title = NULL, room_id = NULL WHERE id = ?')
          .run(issue.id, threadId);
        return this.get(threadId) as ThreadRow;
      }
      // Merges into the issue's thread. A message in both stays in it once.
      this.db.prepare('UPDATE needs_you SET thread_id = ? WHERE thread_id = ?').run(into.id, threadId);
      this.db.prepare('UPDATE delegations SET thread_id = ? WHERE thread_id = ?').run(into.id, threadId);
      this.db
        .prepare('UPDATE OR IGNORE message_links SET thread_id = ? WHERE thread_id = ?')
        .run(into.id, threadId);
      this.db.prepare('DELETE FROM message_links WHERE thread_id = ?').run(threadId);
      this.db
        .prepare('UPDATE threads SET created_at = MIN(created_at, ?) WHERE id = ?')
        .run(thread.createdAt, into.id);
      this.db.prepare('DELETE FROM threads WHERE id = ?').run(threadId);
      return this.get(into.id) as ThreadRow;
    })();
  }

  list(): ThreadRow[] {
    return (this.db.prepare('SELECT * FROM threads ORDER BY created_at, rowid').all() as ThreadDbRow[]).map(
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

/** needs_you rows, as asks: each in a thread (see 031_threads.sql). */
export class AskRepo implements IAskRepo {
  constructor(private readonly db: Db) {}

  add(agentId: string, threadId: string, payload: AskPayload, id: string = randomUUID()): AskRow {
    const { kind, ...rest } = payload;
    this.db
      .prepare(
        'INSERT INTO needs_you (id, agent_id, thread_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, agentId, threadId, kind, JSON.stringify(rest), Date.now());
    return this.get(id) as AskRow;
  }

  get(id: string): AskRow | undefined {
    const row = this.db.prepare('SELECT * FROM needs_you WHERE id = ?').get(id) as AskDbRow | undefined;
    return row && toAsk(row);
  }

  open(): AskRow[] {
    return (
      this.db
        .prepare('SELECT * FROM needs_you WHERE resolved_at IS NULL ORDER BY created_at, rowid')
        .all() as AskDbRow[]
    ).map(toAsk);
  }

  inThread(threadId: string): AskRow[] {
    return (
      this.db
        .prepare('SELECT * FROM needs_you WHERE thread_id = ? ORDER BY created_at, rowid')
        .all(threadId) as AskDbRow[]
    ).map(toAsk);
  }

  update(id: string, payload: AskPayload): void {
    const { kind, ...rest } = payload;
    this.db
      .prepare('UPDATE needs_you SET kind = ?, payload_json = ? WHERE id = ?')
      .run(kind, JSON.stringify(rest), id);
  }

  setAnswer(id: string, answer: string): void {
    this.db
      .prepare(
        `UPDATE needs_you SET payload_json = json_set(payload_json, '$.answer', ?) WHERE id = ? AND kind <> 'crew'`,
      )
      .run(answer, id);
  }

  resolve(ids: readonly string[], at: number = Date.now()): number {
    const stmt = this.db.prepare('UPDATE needs_you SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL');
    return this.db.transaction(() => ids.reduce((n, id) => n + stmt.run(at, id).changes, 0))();
  }

  reopen(ids: readonly string[]): void {
    const stmt = this.db.prepare('UPDATE needs_you SET resolved_at = NULL WHERE id = ?');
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
  constructor(private readonly db: Db) {}

  /** `at` left out: when the message was written (before it waited in a queue), else now. */
  add(link: NewThreadLink): ThreadLink {
    const key = [link.messageId, link.role, link.threadId ?? '', link.askId ?? '', link.under ?? ''];
    return this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO message_links (message_id, role, thread_id, ask_id, under, part_start, part_end, at)
           VALUES (@messageId, @role, @threadId, @askId, @under, @start, @end, COALESCE(@at,
             (SELECT COALESCE(json_extract(body_json, '$.queuedAt'), created_at) FROM messages WHERE id = @messageId),
             @now))`,
        )
        .run({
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
        this.db
          .prepare(
            `SELECT * FROM message_links WHERE message_id = ? AND role = ?
               AND COALESCE(thread_id, '') = ? AND COALESCE(ask_id, '') = ? AND COALESCE(under, '') = ?`,
          )
          .get(...key) as ThreadLinkDbRow,
      );
    })();
  }

  removeIn(messageId: string, threadId: string): void {
    this.db
      .prepare("DELETE FROM message_links WHERE message_id = ? AND role = 'in' AND thread_id = ?")
      .run(messageId, threadId);
  }

  removeSettles(messageId: string): string[] {
    return (
      this.db
        .prepare("DELETE FROM message_links WHERE message_id = ? AND role = 'settles' RETURNING ask_id")
        .all(messageId) as Array<{ ask_id: string }>
    ).map((r) => r.ask_id);
  }

  of(messageId: string): ThreadLink[] {
    return (
      this.db
        .prepare('SELECT * FROM message_links WHERE message_id = ? ORDER BY seq')
        .all(messageId) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  inThread(threadId: string): ThreadLink[] {
    return (
      this.db
        .prepare(
          `WITH own AS (
             SELECT * FROM message_links
             WHERE thread_id = @threadId OR ask_id IN (SELECT id FROM needs_you WHERE thread_id = @threadId))
           SELECT * FROM own
           UNION
           SELECT * FROM message_links WHERE under IN (SELECT message_id FROM own)
           ORDER BY seq`,
        )
        .all({ threadId }) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  forAsk(askId: string): ThreadLink[] {
    return (
      this.db
        .prepare('SELECT * FROM message_links WHERE ask_id = ? ORDER BY seq')
        .all(askId) as ThreadLinkDbRow[]
    ).map(toThreadLink);
  }

  lastSeq(): number {
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'message_links'").get() as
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
  needsYou: NeedsYouRepo;
  delegations: DelegationRepo;
  issueTime: IssueTimeRepo;
  leadNews: LeadNewsRepo;
  links: MessageLinkRepo;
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
    links: new MessageLinkRepo(db),
    personTime: new PersonTimeRepo(db),
    workQueue: new WorkQueueRepo(db),
    namePool: new NamePoolRepo(db),
    needsYou: new NeedsYouRepo(db),
    rooms: new RoomRepo(db),
    agents: new AgentRepo(db),
    messages: new MessageRepo(db),
    settings: new SettingsRepo(db),
    tokenUse: new TokenUseRepo(db),
  };
}
