import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createRepos, migrate, openDatabase, openToRead } from '../../src/core/db';
import { backupPath } from '../../src/core/db/backup';
import { BEFORE_THREADS } from '../../src/core/db/threads-backfill';

const MIGRATIONS = join(__dirname, '../../src/core/db/migrations');
const THREADS = '031_threads.sql';

/** Brings the database to 030, as the app left it before threads. */
function to030(db: Database.Database): void {
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const name of readdirSync(MIGRATIONS)
      .filter((n) => n < THREADS)
      .sort()) {
      db.exec(readFileSync(join(MIGRATIONS, name), 'utf8'));
      db.prepare('INSERT INTO schema_migrations VALUES (?, 1)').run(name);
    }
  })();
}

const gate = { id: 'SAMPLE-1', title: 'Paint the garden gate', url: 'https://example.com/SAMPLE-1' };
const jars = { id: 'SAMPLE-3', title: 'Label the spice jars', url: 'https://example.com/SAMPLE-3' };
const garden = { id: 'room-garden', name: 'Sample Garden' };
const kitchen = { id: 'room-kitchen', name: 'Sample Kitchen' };

/** Every old card kind and link role, as 030 kept them. */
function seed(db: Database.Database): void {
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  for (const r of [garden, kitchen])
    run(
      "INSERT INTO rooms (id, name, kind, path, created_at) VALUES (?, ?, 'workspace', ?, 1)",
      r.id,
      r.name,
      `C:/sample/${r.id}`,
    );
  const agent = (id: string, room: string | null, role = 'worker') =>
    run(
      "INSERT INTO agents (id, room_id, name, engine, role, created_at) VALUES (?, ?, ?, 'claude', ?, 1)",
      id,
      room,
      id,
      role,
    );
  agent('lead', null, 'lead');
  agent('fern', garden.id);
  agent('basil', kitchen.id);
  agent('quill', garden.id);
  run('INSERT INTO issues (id, title, url) VALUES (?, ?, ?)', gate.id, gate.title, gate.url);
  const task = (id: string, worker: string, issue: object, created: number, finished: number | null) =>
    run(
      `INSERT INTO delegations (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at, finished_at, issue_json)
       VALUES (?, 'lead', ?, 'goal', 'Do it.', ?, ?, ?, ?)`,
      id,
      worker,
      finished ? 'done' : 'running',
      created,
      finished,
      JSON.stringify(issue),
    );
  task('paints', 'fern', gate, 100, null);
  task('labels', 'basil', jars, 100, 500_000);

  let at = 1000;
  const msg = (id: string, agentId: string, body: object) =>
    run(
      'INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)',
      id,
      agentId,
      (body as { type: string }).type,
      JSON.stringify(body),
      (at += 1000),
    );
  msg('m-goal', 'lead', { type: 'user', text: 'Paint the gate.' });
  msg('m-asks', 'lead', { type: 'assistant', text: 'Which green?' });
  msg('m-end1', 'lead', { type: 'turn_end', result: 'success' });
  msg('m-report1', 'lead', { type: 'user', text: 'First coat on.', from: 'fern', fromAgentIds: ['fern'] });
  msg('m-asks2', 'lead', { type: 'assistant', text: 'Start the kitchen work?' });
  msg('m-end2', 'lead', { type: 'turn_end', result: 'success' });
  msg('m-updates', 'lead', { type: 'assistant', text: 'Which green, again?' });
  msg('m-answer', 'lead', { type: 'user', text: 'Moss green.', queuedAt: 3500 });
  msg('m-about-room', 'lead', { type: 'user', text: 'How’s the garden?' });
  msg('m-about-none', 'lead', { type: 'user', text: 'Log my hours.' });
  msg('m-settles', 'lead', { type: 'user', text: 'Yes, start it.' });
  msg('m-ask-papa', 'lead', {
    type: 'tool',
    toolUseId: 't1',
    tool: 'ask_papa',
    input: { question: 'Which labels?' },
    startedAt: 1,
  });
  msg('m-report2', 'lead', { type: 'user', text: 'Jars done.', from: 'basil', fromAgentIds: ['basil'] });
  msg('m-reply2', 'lead', { type: 'assistant', text: 'The jars are done.' });
  msg('m-end3', 'lead', { type: 'turn_end', result: 'success' });
  msg('m-to-basil', 'basil', { type: 'user', text: 'Serif, and blue.' });
  msg('m-to-fern', 'fern', { type: 'user', text: 'Thanks.' });
  msg('m-to-quill', 'quill', { type: 'user', text: 'Try again.' });

  const card = (
    id: string,
    agentId: string,
    kind: string,
    payload: object,
    created: number,
    resolved: number | null,
  ) =>
    run(
      'INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      agentId,
      kind,
      JSON.stringify(payload),
      created,
      resolved,
    );
  card(
    'd-gate',
    'lead',
    'decision',
    { room: garden, question: 'Which green?', issue: gate, handOut: 'paints', plan: true },
    2000,
    null,
  );
  card(
    'd-kitchen',
    'lead',
    'decision',
    { room: kitchen, question: 'Start the kitchen work?', queuedId: 'q1' },
    5000,
    null,
  );
  card('d-none', 'lead', 'decision', { room: null, question: 'Log hours now?' }, 5100, 9000);
  card(
    'q-labels',
    'lead',
    'question',
    {
      question: 'Which labels?',
      options: ['Serif', 'Sans'],
      rooms: [kitchen],
      issues: [jars],
      messageId: 'm-ask-papa',
      answer: 'Serif',
    },
    12000,
    13000,
  );
  card('q-garden', 'lead', 'question', { question: 'Water the beds?', rooms: [garden] }, 12100, null);
  card(
    'p-fern',
    'fern',
    'permission',
    { requestId: 'r1', tool: 'Bash', input: { command: 'ls' }, title: 'List files' },
    12200,
    null,
  );
  card('c-garden', 'lead', 'crew', { room: garden, agentIds: ['quill'], kept: true }, 12300, 12400);
  card(
    'done-basil',
    'basil',
    'done',
    { messageId: 'm-report2', asks: 'Which label font?\n\nAnd which colour?' },
    510_000,
    null,
  );
  card('done-fern', 'fern', 'done', { messageId: 'm-asks' }, 12500, null);
  card('e-quill', 'quill', 'error', { message: 'The ladder is missing.' }, 12600, null);
  card('t-old', 'fern', 'tidy', { issue: gate, agentIds: ['fern'] }, 50, 60);
  card('bad', 'quill', 'question', {}, 12700, null);
  run("UPDATE needs_you SET payload_json = 'not json' WHERE id = 'bad'");

  const link = (message: string, role: string, decision: string | null, room: string | null) =>
    run(
      'INSERT INTO message_links (message_id, role, decision_id, room_id, created_at) VALUES (?, ?, ?, ?, 7)',
      message,
      role,
      decision,
      room,
    );
  link('m-asks', 'asks', 'd-gate', null);
  link('m-asks2', 'asks', 'd-kitchen', null);
  link('m-updates', 'updates', 'd-gate', null);
  link('m-answer', 'answers', 'd-gate', null);
  link('m-answer', 'about', 'd-gate', null);
  link('m-about-room', 'about', null, garden.id);
  link('m-about-none', 'about', null, null);
  link('m-settles', 'settles', 'd-kitchen', null);
  link('m-to-basil', 'answers', 'done-basil', null);
  link('m-to-fern', 'answers', 'done-fern', null);
  link('m-to-quill', 'answers', 'e-quill', null);
  link('q-labels', 'about', null, kitchen.id);
  run(
    "INSERT INTO issue_approvals (step, decision_id, message_id, created_at) VALUES ('merge', 'd-gate', 'm-settles', 1)",
  );
}

function migrated(): Database.Database {
  const db = new Database(':memory:');
  to030(db);
  db.transaction(() => seed(db))();
  migrate(db, { threads: true });
  return db;
}

describe('migration 031: threads', () => {
  it('carries every card over as asks in threads, keeping ids, kinds narrowed, open ones open', () => {
    const db = migrated();
    const repos = createRepos(db);
    const threads = repos.threads.list();
    const titled = (room: string | null) =>
      threads.find((t) => t.title === BEFORE_THREADS && t.roomId === room);
    const gateT = repos.threads.forIssue(gate);
    const jarsT = threads.find((t) => t.issueId === jars.id);
    expect(
      threads
        .filter((t) => t.issueId)
        .map((t) => t.issueId)
        .sort(),
    ).toEqual([gate.id, jars.id]);
    expect(
      threads
        .filter((t) => t.title)
        .map((t) => t.roomId ?? '')
        .sort(),
    ).toEqual(['', garden.id, kitchen.id].sort());
    // Its issue's row was made, so the thread can name it.
    expect(repos.issueTime.issue(jars.id)?.title).toBe(jars.title);

    const ask = (id: string) => repos.asks.get(id);
    expect(ask('d-gate')).toMatchObject({
      kind: 'question',
      question: 'Which green?',
      threadId: gateT.id,
      resolvedAt: null,
      agentId: 'lead',
      settle: { room: garden, issue: gate, handOut: 'paints', plan: true },
    });
    expect(ask('d-kitchen')).toMatchObject({
      threadId: titled(kitchen.id)?.id,
      settle: { room: kitchen, queuedId: 'q1' },
      resolvedAt: null,
    });
    expect(ask('d-none')).toMatchObject({ threadId: titled(null)?.id, resolvedAt: 9000 });
    expect(ask('d-none')).not.toHaveProperty('settle');
    expect(ask('q-labels')).toEqual({
      id: 'q-labels',
      agentId: 'lead',
      threadId: jarsT?.id,
      kind: 'question',
      question: 'Which labels?',
      options: ['Serif', 'Sans'],
      answer: 'Serif',
      createdAt: 12000,
      resolvedAt: 13000,
    });
    expect(ask('q-garden')).toMatchObject({ threadId: titled(garden.id)?.id, resolvedAt: null });
    expect(ask('p-fern')).toMatchObject({
      kind: 'permission',
      requestId: 'r1',
      tool: 'Bash',
      title: 'List files',
      threadId: gateT.id,
      resolvedAt: null,
    });
    // A crew offer goes to its room's crew thread, the one forCrew finds.
    const crewT = threads.filter((t) => t.crew);
    expect(crewT).toMatchObject([{ roomId: garden.id, title: null, issueId: null }]);
    expect(repos.threads.forCrew(garden.id).id).toBe(crewT[0]?.id);
    expect(ask('c-garden')).toEqual({
      id: 'c-garden',
      agentId: 'lead',
      threadId: crewT[0]?.id,
      kind: 'crew',
      agentIds: ['quill'],
      kept: true,
      createdAt: 12300,
      resolvedAt: 12400,
    });
    // A finished turn's questions: one ask each, from that agent, in what it was on.
    const fromBasil = repos.asks.inThread(jarsT?.id as string).filter((a) => a.agentId === 'basil');
    expect(fromBasil.map((a) => [a.kind === 'question' && a.question, a.resolvedAt])).toEqual([
      ['Which label font?', null],
      ['And which colour?', null],
    ]);
    expect(fromBasil[0]?.id).toBe('done-basil');
    // A finished turn that asked nothing isn't an ask; an error is kept, closed.
    expect(ask('done-fern')).toBeUndefined();
    expect(ask('e-quill')).toMatchObject({
      kind: 'question',
      question: 'The ladder is missing.',
      threadId: titled(garden.id)?.id,
    });
    expect(ask('e-quill')?.resolvedAt).not.toBeNull();
    expect(ask('t-old')).toMatchObject({ kind: 'question', resolvedAt: 60 });
    expect(ask('bad')).toMatchObject({ kind: 'question', threadId: titled(garden.id)?.id });

    // 12 cards: one dropped, one split in two.
    expect((db.prepare('SELECT COUNT(*) AS n FROM needs_you').get() as { n: number }).n).toBe(12);
    expect(repos.asks.open().map((a) => a.id)).toEqual(
      expect.arrayContaining(['d-gate', 'd-kitchen', 'q-garden', 'p-fern', 'done-basil', 'bad']),
    );
    expect(repos.asks.open()).toHaveLength(7);
    db.close();
  });

  it('maps every link to its new role and target, and folds reports under the turn that read them', () => {
    const db = migrated();
    const repos = createRepos(db);
    const threads = repos.threads.list();
    const titled = (room: string | null) =>
      threads.find((t) => t.title === BEFORE_THREADS && t.roomId === room)?.id;
    const gateT = repos.threads.forIssue(gate).id;
    const jarsT = threads.find((t) => t.issueId === jars.id)?.id;
    const target = (m: string) =>
      repos.threadLinks.of(m).map((l) => [l.role, l.threadId ?? l.askId ?? l.under]);

    expect(target('m-asks')).toEqual([['asks', 'd-gate']]);
    expect(target('m-updates')).toEqual([['updates', 'd-gate']]);
    expect(target('m-answer')).toEqual([
      ['answers', 'd-gate'],
      ['in', gateT],
    ]);
    expect(repos.threadLinks.of('m-answer')[0]?.at).toBe(3500);
    expect(target('m-about-room')).toEqual([['in', titled(garden.id)]]);
    expect(target('m-about-none')).toEqual([['in', titled(null)]]);
    expect(target('m-settles')).toEqual([['settles', 'd-kitchen']]);
    expect(target('m-ask-papa')).toEqual([['asks', 'q-labels']]);
    const basilAsks = repos.asks
      .inThread(jarsT as string)
      .filter((a) => a.agentId === 'basil')
      .map((a) => a.id);
    expect(target('m-to-basil')).toEqual(basilAsks.map((id) => ['answers', id]));
    expect(target('m-to-fern')).toEqual([]);
    expect(target('m-to-quill')).toEqual([['answers', 'e-quill']]);
    // The answer to an ask_papa question was its row, not a message: it's kept on the ask.
    expect(target('q-labels')).toEqual([]);
    // Read by a turn whose message asked something: under it. Else in what its agent was on.
    expect(target('m-report1')).toEqual([['details', 'm-asks2']]);
    expect(target('m-report2')).toEqual([['in', jarsT]]);
    expect(repos.threadLinks.inThread(titled(kitchen.id) as string).map((l) => l.messageId)).toEqual(
      expect.arrayContaining(['m-asks2', 'm-settles', 'm-report1']),
    );
    expect(repos.threadLinks.lastSeq()).toBeGreaterThan(0);
    db.close();
  });

  it('leaves nothing orphaned, and what names a card still finds it', () => {
    const db = migrated();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const orphans = db
      .prepare(
        `SELECT COUNT(*) AS n FROM message_links l
         WHERE (l.thread_id IS NOT NULL AND l.thread_id NOT IN (SELECT id FROM threads))
            OR (l.ask_id IS NOT NULL AND l.ask_id NOT IN (SELECT id FROM needs_you))
            OR (l.under IS NOT NULL AND l.under NOT IN (SELECT id FROM messages))`,
      )
      .get() as { n: number };
    expect(orphans.n).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM needs_you WHERE thread_id NOT IN (SELECT id FROM threads)').get(),
    ).toEqual({ n: 0 });
    // Every thread has something in it.
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM threads t WHERE NOT EXISTS (SELECT 1 FROM needs_you WHERE thread_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM message_links WHERE thread_id = t.id)`,
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(db.prepare('SELECT decision_id FROM issue_approvals').all()).toEqual([{ decision_id: 'd-gate' }]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(18);
    db.close();
  });

  it('backs a database on disk up beside it first, as it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-031-'));
    const file = join(dir, 'estate.sqlite');
    try {
      const old = new Database(file);
      to030(old);
      old.transaction(() => seed(old))();
      old.close();
      const at = new Date();
      const expected = backupPath(file, THREADS, at);
      expect(expected).toMatch(/estate-before-031-\d{4}-\d{2}-\d{2}\.sqlite$/);

      openDatabase(file, { threads: true }).close();

      expect(existsSync(expected)).toBe(true);
      const copy = openToRead(expected);
      try {
        expect(copy.prepare("SELECT 1 FROM sqlite_master WHERE name = 'threads'").get()).toBeUndefined();
        expect(copy.prepare('SELECT COUNT(*) AS n FROM needs_you').get()).toEqual({ n: 12 });
      } finally {
        copy.close();
      }
      // A second on the same day doesn't overwrite the first.
      expect(backupPath(file, THREADS, at)).toMatch(/-2\.sqlite$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('doesn’t migrate if the backup fails', () => {
    const db = new Database(':memory:');
    to030(db);
    db.transaction(() => seed(db))();
    expect(() =>
      migrate(db, {
        threads: true,
        backUp: () => {
          throw new Error('The disk is full.');
        },
      }),
    ).toThrow('The disk is full.');
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(THREADS)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'threads'").get()).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM needs_you').get()).toEqual({ n: 12 });
    db.close();
  });

  it('backs nothing up for a new database', () => {
    const db = new Database(':memory:');
    let asked = 0;
    migrate(db, { threads: true, backUp: () => void asked++ });
    expect(asked).toBe(0);
    expect(createRepos(db).threads.list()).toEqual([]);
    db.close();
  });

  it('stays off unless asked for: no backup, the old tables, and the old repos still work', () => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-031-'));
    const file = join(dir, 'estate.sqlite');
    try {
      const old = new Database(file);
      to030(old);
      old.transaction(() => seed(old))();
      old.close();

      const repos = createRepos(openDatabase(file));
      try {
        expect(readdirSync(dir).filter((f) => f.includes('-before-'))).toEqual([]);
        const db = repos.db;
        expect(db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(THREADS)).toBeUndefined();
        expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'threads'").get()).toBeUndefined();
        expect(repos.needsYou.get('d-gate')?.kind).toBe('decision');
        const plan = repos.delegations.create({
          leadAgentId: 'lead',
          workerAgentId: 'fern',
          goalId: 'goal',
          task: 'Plan it.',
        });
        expect(plan.threadId).toBeNull();
        repos.delegations.giveIssue('none', gate);
        const done = repos.needsYou.add('basil', { kind: 'done', summary: 'The jars are labelled.' });
        expect(repos.needsYou.get(done.id)?.kind).toBe('done');
        repos.links.add('m-report2', 'asks', { decisionId: done.id });
        expect(repos.links.of('m-report2')).toEqual(
          expect.arrayContaining([expect.objectContaining({ role: 'asks', decisionId: done.id })]),
        );
      } finally {
        repos.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
