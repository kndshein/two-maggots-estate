import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepos, migrate, openDatabase, runOnce, type Repos } from '../../src/core/db';
import { FIX_NAME } from '../../src/core/time/server-fix';
import { deskTime, totalMs } from '../../src/core/time/spans';
import { createApp } from '../../src/main/app';
import { DB_FILE } from '../../src/main/legacy-data';
import { FakeEngine } from '../fakes/fake-engine';
import { fakeNameModel } from '../fakes/fake-names';
import { noProcesses } from '../fakes/fake-processes';

// Tests stay in memory unless the file itself is what they test: on Windows CI,
// creating, syncing and deleting SQLite files is slow and sometimes stalls for
// seconds (one test once took 19s).

/** Tracks every connection `test` opens so all are closed before the folder goes: Windows won't delete open SQLite files. */
function onDisk(test: (open: () => Repos) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'estate-db-'));
  const opened: Repos[] = [];
  try {
    test(() => {
      const repos = createRepos(openDatabase(join(dir, 'test.sqlite')));
      opened.push(repos);
      return repos;
    });
  } finally {
    for (const repos of opened) if (repos.db.open) repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const MIGRATIONS = join(__dirname, '../../src/core/db/migrations');

/**
 * A database as the app left it before migration `before` (like '011'), with
 * `seed` adding its rows. Built in one transaction, as `migrate` runs each
 * migration in one. Foreign keys are on, as the app always has them, and set
 * before the transaction, since SQLite ignores the pragma inside one.
 */
function oldDatabase(before: string, seed: (db: Database.Database) => void): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const name of readdirSync(MIGRATIONS)
      .filter((n) => n < before)
      .sort()) {
      db.exec(readFileSync(join(MIGRATIONS, name), 'utf8'));
      db.prepare('INSERT INTO schema_migrations VALUES (?, 1)').run(name);
    }
    seed(db);
  })();
  return db;
}

describe('database', () => {
  let repos: Repos;

  beforeEach(() => {
    repos = createRepos(openDatabase(':memory:'));
  });

  afterEach(() => {
    repos.db.close();
  });

  it('uses WAL and foreign keys', () =>
    onDisk((open) => {
      const { db } = open();
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    }));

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
      { name: '010_token_use.sql' },
      { name: '011_plans_in_flight.sql' },
      { name: '012_crew_offers.sql' },
      { name: '013_dev_servers.sql' },
      { name: '014_room_linear_source.sql' },
      { name: '015_messages_by_time.sql' },
      { name: '016_agent_ids.sql' },
      { name: '017_name_pool.sql' },
      { name: '018_agent_repo_worktrees.sql' },
      { name: '019_released_tasks.sql' },
      { name: '020_resume_paused.sql' },
      { name: '021_helpers_and_approvals.sql' },
      { name: '022_time_sources.sql' },
      { name: '023_time_away.sql' },
      { name: '024_person_time.sql' },
      { name: '025_waiting_time.sql' },
      { name: '026_message_links.sql' },
      { name: '027_lead_news.sql' },
      { name: '028_dev_server_identity.sql' },
      { name: '029_issue_project.sql' },
      { name: '030_dev_server_names.sql' },
      { name: '031_threads.sql' },
      { name: '032_desk_time.sql' },
      { name: '033_away_uat_cut.sql' },
      { name: '034_december_harvest_ids.sql' },
      { name: '035_invoiced_rework.sql' },
      { name: '036_thread_merges.sql' },
      { name: '037_rework_kept.sql' },
      { name: '038_app_ran.sql' },
      { name: '039_app_closed.sql' },
      { name: '040_away_desk_undone.sql' },
      { name: '041_held_done.sql' },
    ]);
  });

  it.each([
    ['038 as first made', () => {}],
    [
      '038 when it also made app_closed',
      (db: Database.Database) =>
        db.exec(`CREATE TABLE app_closed (start_at INTEGER NOT NULL, end_at INTEGER NOT NULL);
          CREATE INDEX app_closed_end ON app_closed (end_at);`),
    ],
  ])('gives a database that ran %s the closed-app table', (_, earlier) => {
    const old = oldDatabase('039', earlier);
    migrate(old);
    const upgraded = createRepos(old);
    upgraded.issueTime.ran(1000);
    upgraded.issueTime.started(61000);
    expect(upgraded.issueTime.closedIn(0, 100000)).toEqual([[1000, 61000]]);
    old.close();
  });

  it("upgrades a database ME-153's fix was run on before its migration: the fix's mark stays, and so does its time", () => {
    // 0.21.0 had migrations up to 020; the fix script doesn't run migrations.
    const old = oldDatabase('021', (db) => {
      db.exec(`INSERT INTO issues (id, title, url) VALUES ('QQ-1', 'One', 'u');
        INSERT INTO issue_time (issue_id, kind, start_at, end_at) VALUES ('QQ-1', 'activity', 1000, 61000);`);
      runOnce(db, FIX_NAME, () => {});
    });

    migrate(old);
    migrate(old);
    const names = old.prepare('SELECT name FROM schema_migrations ORDER BY name').pluck().all();
    const fresh = repos.db.prepare('SELECT name FROM schema_migrations ORDER BY name').pluck().all();
    expect(names).toEqual([...fresh, FIX_NAME]);
    expect(runOnce(old, FIX_NAME, () => expect.unreachable())).toBe(false);
    const upgraded = createRepos(old);
    expect(upgraded.issueTime.open('QQ-1').spans).toEqual([[1000, 61000]]);
    expect(old.prepare('SELECT source FROM issue_time').pluck().all()).toEqual([null]);
    old.close();
  });

  it("bills an agent's run from before the person's presence was kept, not logged yet, by their messages then", () => {
    const MIN = 60_000;
    const T = new Date(2026, 11, 8, 10).getTime();
    const old = oldDatabase('032', (db) => {
      db.exec(`INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1);
        INSERT INTO issues (id, title, url) VALUES ('QQ-1', 'Footer', 'u');`);
      db.prepare(
        "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source, exact) VALUES ('QQ-1', 'activity', ?, ?, 'agent', 0)",
      ).run(T, T + 20 * MIN);
      const say = db.prepare(
        "INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, 'lead', 'user', ?, ?)",
      );
      // Written as the run started, sent when the majordomo was free.
      say.run('m1', JSON.stringify({ type: 'user', text: 'Footer?', queuedAt: T }), T + 2 * MIN);
      say.run('m2', JSON.stringify({ type: 'user', text: 'Done', from: 'Pip' }), T + 3 * MIN);
      say.run('m3', JSON.stringify({ type: 'user', text: 'Looks good' }), T + 20 * MIN);
      say.run('m4', JSON.stringify({ type: 'user', text: 'Later' }), T + 200 * MIN);
      say.run('torn', '{"type":"user","te', T + 4 * MIN);
      db.prepare("INSERT INTO person_time (start_at, end_at, place) VALUES (?, ?, 'held')").run(
        T + 100 * MIN,
        T + 101 * MIN,
      );
    });

    migrate(old);
    expect(old.prepare("SELECT start_at, end_at FROM person_time WHERE place = 'loose'").raw().all()).toEqual(
      [
        [T, T],
        [T + 20 * MIN, T + 20 * MIN],
      ],
    );
    const { runs, handsOn, present } = createRepos(old).issueTime.deskInputs();
    const desk = deskTime(runs, handsOn, present).get('QQ-1');
    // Present at its start and its end (within IDLE_MS), so all of the run bills.
    expect([...(desk?.values() ?? [])]).toEqual([20 * MIN]);
    old.close();
  });

  it('moves what messages and decisions held about each other into links, losing nothing', () => {
    const decision = (over: object) => JSON.stringify({ room: { id: 'r1', name: 'Garden' }, ...over });
    const old = oldDatabase('026', (db) => {
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'Garden', 'repo', '/g', 1);
        INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1);`);
      const ask =
        db.prepare(`INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at, resolved_at)
        VALUES (?, 'lead', ?, ?, ?, ?)`);
      ask.run('merge', 'decision', decision({ question: 'Merge it?', messageId: 'm1' }), 10, null);
      ask.run('plan', 'decision', decision({ question: 'Choose a plan for QQ-1 "Footer"' }), 11, null);
      ask.run(
        'queued',
        'decision',
        decision({ question: 'Choose a plan for lunch?', queuedId: 'q1', messageId: 'm1' }),
        12,
        50,
      );
      ask.run('done', 'done', '{"text":"Choose a plan for QQ-2"}', 13, null);
      const say = db.prepare(`INSERT INTO messages (id, agent_id, role, body_json, created_at)
        VALUES (?, 'lead', ?, ?, ?)`);
      say.run('m1', 'assistant', '{"type":"assistant","text":"Merge it?","roomId":"r1"}', 9);
      say.run('m2', 'user', '{"type":"user","text":"Yes","answering":"merge","queuedAt":19}', 20);
      say.run(
        'm3',
        'system',
        '{"type":"note","text":"No","unsent":{"reason":"why","answering":"merge"}}',
        21,
      );
      say.run('m4', 'user', '{"type":"user","text":"Hello"}', 22);
      // Its decision is gone.
      say.run('m5', 'user', '{"type":"user","text":"Lost","answering":"gone"}', 23);
      // Torn rows are left as they are, rather than stopping the upgrade.
      ask.run('torn', 'decision', '{"question":"Choose a plan for', 14, 15);
      db.exec(`INSERT INTO agents (id, room_id, name, engine, role, status, created_at)
        VALUES ('pip', 'r1', 'Pip', 'claude', 'worker', 'idle', 1);
        INSERT INTO messages (id, agent_id, role, body_json, created_at)
        VALUES ('torn', 'pip', 'user', '{"type":"user","answering":"mer', 24);`);
    });

    migrate(old);
    migrate(old);
    // Then on into threads (031): each decision an ask, each link one to its ask.
    const { asks, threadLinks, messages } = createRepos(old);
    const linked = (askId: string) => threadLinks.forAsk(askId).map((l) => [l.messageId, l.role, l.at]);
    expect(linked('merge')).toEqual([
      ['m1', 'asks', 9],
      ['m2', 'answers', 19],
      ['m3', 'answers', 21],
    ]);
    expect(linked('queued')).toEqual([['m1', 'asks', 9]]);
    expect(linked('plan')).toEqual([]);
    expect(threadLinks.of('m5')).toEqual([]);
    expect(messages.list('lead').map((m) => m.body)).toEqual([
      { type: 'assistant', text: 'Merge it?', roomId: 'r1' },
      { type: 'user', text: 'Yes', queuedAt: 19 },
      { type: 'note', text: 'No', unsent: { reason: 'why' } },
      { type: 'user', text: 'Hello' },
      { type: 'user', text: 'Lost' },
    ]);
    expect(asks.get('merge')).toMatchObject({
      kind: 'question',
      question: 'Merge it?',
      settle: { room: { id: 'r1' } },
      resolvedAt: null,
    });
    expect(asks.get('merge')).not.toHaveProperty('messageId');
    expect(asks.get('merge')).not.toHaveProperty('settle.plan');
    expect(asks.get('plan')).toMatchObject({ settle: { plan: true }, resolvedAt: null });
    expect(asks.get('queued')).toMatchObject({ settle: { queuedId: 'q1' }, resolvedAt: 50 });
    expect(asks.get('queued')).not.toHaveProperty('settle.plan');
    expect(threadLinks.lastSeq()).toBeGreaterThan(3);
    // The torn row is kept, still closed, rather than stopping the upgrade.
    expect(asks.get('torn')).toMatchObject({ resolvedAt: 15 });
    expect(old.pragma('foreign_key_check')).toEqual([]);
    old.close();
  });

  it('counts nothing new when plans start to count: only what was in flight before stays', () => {
    const issue = (n: number) =>
      JSON.stringify({ id: `QQ-${n}`, title: `Issue ${n}`, url: `https://x/QQ-${n}` });
    const old = oldDatabase('011', (db) => {
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'R', 'repo', '/r', 1);
        INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1),
          ('a1', 'r1', 'Pip', 'claude', 'worker', 'idle', 1),
          ('a2', 'r1', 'Moss', 'antigravity', 'worker', 'idle', 1);`);
      const add = db.prepare(`INSERT INTO delegations
        (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at, phase, issue_json)
        VALUES (?, 'lead', ?, 'g', 't', 'done', ?, ?, ?)`);
      // Planned only: didn't count before, so it doesn't start to.
      add.run('d1', 'a2', 10, 'plan', issue(1));
      // Planned, then worked on: still in flight.
      add.run('d2', 'a1', 11, 'plan', issue(2));
      add.run('d3', 'a1', 12, 'work', issue(2));
      // A plan with no issue from before: no draft, so it never counts.
      add.run('d4', 'a2', 13, 'plan', null);
    });

    migrate(old);
    const upgraded = createRepos(old);
    expect(upgraded.delegations.issuesInFlight().map((f) => [f.issue?.id, f.worked, f.since])).toEqual([
      ['QQ-2', true, 11],
    ]);
    // A new plan on the planned-only issue counts from now (a hand-out in the
    // migration's own millisecond wouldn't: it's released at that time).
    const migrated = Date.now();
    while (Date.now() === migrated);
    upgraded.delegations.create({
      leadAgentId: 'lead',
      workerAgentId: 'a2',
      goalId: 'g',
      task: 't',
      phase: 'plan',
      issue: JSON.parse(issue(1)),
    });
    expect(upgraded.delegations.issuesInFlight().map((f) => f.issue?.id)).toEqual(['QQ-2', 'QQ-1']);
    upgraded.db.close();
  });

  it('brings decisions from before the upgrade back with what was said about them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-upgrade-'));
    const old = oldDatabase('026', (db) => {
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'Garden', 'workspace', '/g', 1);
        INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1);
        INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at) VALUES
          ('answered', 'lead', 'decision', '{"question":"Merge it?","room":{"id":"r1","name":"Garden"},"messageId":"m1"}', 10),
          ('new', 'lead', 'decision', '{"question":"Which colour?","messageId":"m3"}', 30);
        INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES
          ('m1', 'lead', 'assistant', '{"type":"assistant","text":"Merge it?","roomId":"r1"}', 9),
          ('m2', 'lead', 'user', '{"type":"user","text":"After lunch","answering":"answered"}', 20),
          ('m3', 'lead', 'assistant', '{"type":"assistant","text":"Which colour?"}', 29);`);
    });
    old.prepare('VACUUM INTO ?').run(join(dir, DB_FILE));
    old.close();
    const app = createApp({
      dataDir: dir,
      // As the installed app finds it on its first start after an update from before folder marks.
      folder: { installed: true, usual: dir },
      engines: { claude: new FakeEngine() },
      processes: noProcesses,
      askModel: fakeNameModel().ask,
    });
    try {
      // Nobody is on either now, so both wait on the person.
      const open = app.threads.openAsks({ waitsOn: 'papa' });
      expect(open.map((a) => a.id)).toEqual(['answered', 'new']);
      const said = (askId: string) =>
        app.threads
          .history(open.find((a) => a.id === askId)!.threadId)
          .entries.filter((e) => e.askIds.includes(askId))
          .map((e) => [e.message.id, e.role]);
      expect(said('answered')).toEqual([
        ['m1', 'asks'],
        ['m2', 'answers'],
      ]);
      expect(said('new')).toEqual([['m3', 'asks']]);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keys dev servers by agent and name, keeping a running server’s row as its dev script', () => {
    const old = oldDatabase('029', (db) =>
      db.exec(`INSERT INTO dev_servers (agent_id, room_id, pid, port, cwd, started_at, executable, command_line)
        VALUES ('pip', 'r1', 4242, 5173, 'C:\\wt\\pip', 1000, 'cmd.exe', 'cmd.exe /c npm run dev'),
        ('moss', 'r1', 4343, 5174, 'C:\\wt\\moss', 2000, NULL, NULL)`),
    );
    migrate(old);
    const { devServers } = createRepos(old);
    expect(devServers.list()).toEqual([
      {
        agentId: 'pip',
        name: 'dev',
        roomId: 'r1',
        pid: 4242,
        port: 5173,
        cwd: 'C:\\wt\\pip',
        startedAt: 1000,
        executable: 'cmd.exe',
        commandLine: 'cmd.exe /c npm run dev',
      },
      expect.objectContaining({ agentId: 'moss', name: 'dev', pid: 4343, executable: null }),
    ]);
    // An agent may now run several, and one with no port.
    const row = { roomId: 'r1', cwd: 'x', startedAt: 3, executable: null, commandLine: null };
    devServers.put({ ...row, agentId: 'pip', name: 'watch', pid: 1, port: null });
    devServers.remove('pip', 'dev', 999);
    expect(devServers.list().map((r) => `${r.agentId}:${r.name}`)).toEqual([
      'pip:dev',
      'moss:dev',
      'pip:watch',
    ]);
    devServers.remove('pip', 'dev');
    expect(devServers.list().map((r) => `${r.agentId}:${r.name}:${r.port}`)).toEqual([
      'moss:dev:5174',
      'pip:watch:null',
    ]);
    old.close();
  });

  it('starts with nothing to tell the majordomo, and keeps what it has to from then on', () => {
    const body = (b: object) => JSON.stringify(b);
    const old = oldDatabase('027', (db) => {
      db.exec(`INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
        ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1), ('pip', NULL, 'Pip', 'claude', 'worker', 'idle', 1)`);
      const add = db.prepare(
        "INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, 'pip', 'x', ?, ?)",
      );
      add.run('m1', body({ type: 'user', text: 'Sweep the path' }), 10);
      add.run('m2', body({ type: 'assistant', text: 'Swept.' }), 20);
      add.run('m3', body({ type: 'user', text: 'A report.', from: 'Moss' }), 30);
      add.run('m4', '{"type":"assis', 40);
    });
    migrate(old);
    const { agents, leadNews } = createRepos(old);
    expect(leadNews.list()).toEqual([]);
    expect(agents.passedOn('lead')).toEqual({ wrote: null, said: null, answered: [] });
    // What was said before counts as told.
    expect(agents.passedOn('pip')).toEqual({ wrote: 'm1', said: 'm2', answered: [] });

    const news = { kind: 'more' as const, text: 'Done.', from: 'Pip', workerIds: [], delegationIds: [] };
    const [first, second] = [leadNews.add(news), leadNews.add({ ...news, text: 'And swept.' })];
    expect(leadNews.list()).toEqual([first, second]);
    leadNews.remove(first!.id);
    expect(leadNews.list()).toEqual([second]);
    const passedOn = { wrote: 'm1', said: null, answered: ['Green'] };
    agents.setPassedOn('lead', passedOn);
    expect(agents.passedOn('lead')).toEqual(passedOn);
    old.close();
  });

  it('keeps questions from before the upgrade, to be answered, and drops tool prompts that are gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-upgrade-'));
    const old = oldDatabase('026', (db) => {
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'Garden', 'workspace', '${dir}', 1);
        INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1),
          ('pip', 'r1', 'Pip', 'claude', 'worker', 'idle', 1),
          ('moss', 'r1', 'Moss', 'claude', 'worker', 'error', 1),
          ('fern', 'r1', 'Fern', 'claude', 'worker', 'waiting_permission', 1);
        INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at) VALUES
          ('done', 'pip', 'done', '{"summary":"Swept the path."}', 10),
          ('error', 'moss', 'error', '{"message":"It broke"}', 20),
          ('asks', 'fern', 'permission', '{"requestId":"q","tool":"AskUserQuestion","input":{},"questions":[{"question":"Which gate?","options":[{"label":"Front"}]}]}', 30),
          ('tool', 'fern', 'permission', '{"requestId":"t","tool":"Bash","input":{}}', 40);`);
    });
    old.prepare('VACUUM INTO ?').run(join(dir, DB_FILE));
    old.close();
    const app = createApp({
      dataDir: dir,
      // As the installed app finds it on its first start after an update from before folder marks.
      folder: { installed: true, usual: dir },
      engines: { claude: new FakeEngine() },
      processes: noProcesses,
      askModel: fakeNameModel().ask,
    });
    try {
      // Not the tool prompt: nothing is left to allow. Nor the finished work, or the error: those
      // were the agents' own news, which the majordomo reads in their chats now.
      expect(app.threads.openAsks().map((a) => [a.id, a.kind, a.late])).toEqual([
        ['asks', 'permission', true],
      ]);
      expect(app.repos.asks.get('error')?.resolvedAt).not.toBeNull();
      await app.refreshLogins();
      await app.threads.answer('asks', ['Front']);
      const sent = (id: string) => app.repos.messages.list(id).map((m) => m.body);
      expect(sent('fern')).toContainEqual(expect.objectContaining({ type: 'user', text: 'Front' }));
      expect(app.threads.openAsks().filter((a) => a.kind !== 'crew')).toEqual([]);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fills in the ids of the agents and rooms the majordomo's earlier calls and reports were about, once", () => {
    const body = (b: object) => JSON.stringify(b);
    const call = (tool: string, input: object, extra: object = {}) =>
      body({ type: 'tool', toolId: 't', tool: `mcp__estate__${tool}`, input, status: 'ok', ...extra });
    const old = oldDatabase('016', (db) => {
      const add = db.prepare(
        "INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, 'x', ?, ?)",
      );
      // Two Pips: the first archived at 100, the second made at 200. Two rooms called Shed.
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES
          ('r1', 'Garden', 'workspace', 'g', 1), ('r2', 'Shed', 'workspace', 's', 1), ('r3', 'shed', 'workspace', 's2', 1);
        INSERT INTO agents (id, room_id, name, engine, role, status, created_at, archived_at) VALUES
          ('lead', NULL, 'Majordomo', 'claude', 'lead', 'idle', 1, NULL),
          ('p1', 'r1', 'Pip', 'claude', 'worker', 'idle', 1, 100),
          ('p2', 'r2', 'Pip', 'claude', 'worker', 'idle', 200, NULL);
        INSERT INTO delegations (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at) VALUES
          ('d1', 'lead', 'p1', 'g', 'x', 'done', 50);`);
      add.run('m1', 'lead', call('delegate', { agent: 'Pip', task: 'x', room: 'garden' }), 50);
      add.run('m2', 'lead', call('delegate', { agent: ' pip ', task: 'x' }), 300);
      add.run('m3', 'lead', call('check', { delegationId: 'd1' }), 400);
      add.run('m4', 'lead', call('cancel', { agent: 'p1' }), 400);
      // Its task goes first, as the tool went by it.
      add.run('m12', 'lead', call('cancel', { delegationId: 'd1', agent: 'p2' }), 400);
      add.run('m5', 'lead', call('delegate', { room: 'Shed', task: 'x' }), 400);
      add.run('m6', 'lead', call('read_chat', { agent: 'Pip' }), 50);
      add.run('m7', 'lead', call('delegate', { agent: 'Pip', task: 'x' }, { agentIds: ['p2'] }), 50);
      // Between the two Pips: no Pip was alive.
      add.run('m8', 'lead', call('delegate', { agent: 'Pip', task: 'x' }), 150);
      add.run('m9', 'lead', body({ type: 'user', text: 'Done.', from: 'Pip' }), 50);
      add.run('m10', 'lead', body({ type: 'user', text: 'Hi.', from: 'Two Maggots Estate' }), 50);
      add.run('m11', 'p1', call('delegate', { agent: 'Pip', task: 'x' }), 50);
    });

    migrate(old);
    const upgraded = createRepos(old);
    const bodies = new Map(
      (
        upgraded.db.prepare('SELECT id, body_json FROM messages').all() as { id: string; body_json: string }[]
      ).map((r) => [r.id, JSON.parse(r.body_json)]),
    );
    const ids = (id: string) => ({
      agentIds: bodies.get(id).agentIds,
      roomIds: bodies.get(id).roomIds,
      fromAgentIds: bodies.get(id).fromAgentIds,
    });
    expect(ids('m1')).toEqual({ agentIds: ['p1'], roomIds: ['r1'], fromAgentIds: undefined });
    expect(ids('m2').agentIds).toEqual(['p2']);
    expect(ids('m3').agentIds).toEqual(['p1']);
    expect(ids('m4').agentIds).toEqual(['p1']);
    expect(ids('m12').agentIds).toEqual(['p1']);
    // Two rooms had the name: left as it was.
    expect(ids('m5').roomIds).toBeUndefined();
    expect(ids('m6').agentIds).toBeUndefined();
    expect(ids('m7').agentIds).toEqual(['p2']);
    expect(ids('m8').agentIds).toBeUndefined();
    expect(ids('m9').fromAgentIds).toEqual(['p1']);
    expect(ids('m10').fromAgentIds).toBeUndefined();
    // Only the majordomo's calls.
    expect(ids('m11').agentIds).toBeUndefined();
    upgraded.db.close();
  });

  it("closes open offers to archive a done issue's agents", () => {
    const old = oldDatabase('012', (db) =>
      db.exec(`INSERT INTO agents (id, room_id, name, engine, role, status, created_at) VALUES
          ('a1', NULL, 'Pip', 'claude', 'worker', 'idle', 1);
        INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at) VALUES
          ('t1', 'a1', 'tidy', '{"kind":"tidy","issue":{"id":"QQ-1","title":"x","url":"u"},"agentIds":["a1"]}', 1),
          ('d1', 'a1', 'done', '{"kind":"done","summary":"Did it."}', 1);`),
    );

    migrate(old);
    const upgraded = createRepos(old);
    // Kept closed through threads (031); the finished work left the person nothing to answer.
    expect(upgraded.asks.get('t1')?.resolvedAt).not.toBeNull();
    expect(upgraded.asks.open()).toEqual([]);
    upgraded.db.close();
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

  it("keeps time rows from before sources were tagged, untagged, and doesn't join new activity onto them", () => {
    const old = oldDatabase('020', (db) =>
      db.exec(`INSERT INTO issues (id, title, url) VALUES ('GRN-1', 'Header', 'u');
        INSERT INTO issue_time (issue_id, kind, start_at, end_at) VALUES ('GRN-1', 'activity', 1000, 5000);
        INSERT INTO issue_time (issue_id, kind, start_at, end_at, adjust_ms) VALUES ('GRN-1', 'manual', 6000, 6000, 60000);`),
    );
    migrate(old);
    const upgraded = createRepos(old);
    upgraded.issueTime.addAgentTime('GRN-1', 5000, 9000);
    upgraded.issueTime.addAgentTime('GRN-1', 9000, 12000);
    expect(old.prepare('SELECT kind, source, start_at, end_at FROM issue_time ORDER BY id').all()).toEqual([
      { kind: 'activity', source: null, start_at: 1000, end_at: 5000 },
      { kind: 'manual', source: null, start_at: 6000, end_at: 6000 },
      { kind: 'activity', source: 'agent', start_at: 5000, end_at: 12000 },
    ]);
    expect(upgraded.issueTime.open('GRN-1')).toEqual({
      spans: [
        [1000, 5000],
        [5000, 12000],
      ],
      exactSpans: [],
      uatSpans: [],
      awaySpans: [],
      adjustMs: 60000,
      deskDays: new Map(),
    });
    expect(() =>
      old
        .prepare(
          "INSERT INTO issue_time (issue_id, kind, start_at, end_at, source) VALUES ('GRN-1', 'activity', 1, 1, 'bot')",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(upgraded.issueTime.uatTimer()).toBeNull();
    old.close();
  });

  it('upgrades time from before the person’s was exact: it stays as it was, and still joins across gaps', () => {
    const old = oldDatabase('024', (db) =>
      db.exec(`INSERT INTO issues (id, title, url) VALUES ('GRN-1', 'Header', 'u');
        INSERT INTO issue_time (issue_id, kind, start_at, end_at, source) VALUES
          ('GRN-1', 'activity', 0, 60000, 'person'), ('GRN-1', 'activity', 120000, 180000, 'uat'),
          ('GRN-1', 'activity', 240000, 300000, 'uat'), ('GRN-1', 'activity', 360000, 420000, 'agent');
        INSERT INTO uat_timer (id, issue_id, started_at, last_seen_at) VALUES (1, 'GRN-1', 120000, 300000);`),
    );
    const rows = () => old.prepare('SELECT * FROM issue_time ORDER BY id').all() as Array<{ id: number }>;
    const before = rows();
    migrate(old);
    expect(rows()).toEqual(
      before.map((r) => ({
        ...r,
        exact: 0,
        waiting_agent: null,
        kept_ms: 0,
        claim: null,
        instead_of: null,
        kept_onto: 0,
      })),
    );
    const { issueTime } = createRepos(old);
    const open = issueTime.open('GRN-1');
    expect(totalMs(open.spans, open.exactSpans)).toBe(420_000);
    expect(open.uatSpans).toEqual([[120_000, 300_000]]);
    // Time from here on joins nothing, the timer left running's too.
    issueTime.stopUat(330_000);
    expect(rows().slice(0, 4)).toMatchObject(before);
    expect(issueTime.open('GRN-1')).toMatchObject({
      exactSpans: [[300_000, 330_000]],
      uatSpans: [[120_000, 330_000]],
    });
    old.close();
  });

  it("reads many issues' time at once, each as on its own", () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2', 'ZZ-3']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    issueTime.addAgentTime('ZZ-1', 0, 60_000);
    issueTime.addPersonTime('ZZ-1', [[120_000, 180_000]]);
    issueTime.addPersonTime('ZZ-1', [[200_000, 260_000]], 'uat');
    issueTime.addAwayTime('ZZ-1', [[300_000, 360_000]]);
    issueTime.addManual('ZZ-1', 400_000, 30_000);
    issueTime.addAgentTime('ZZ-2', 0, 90_000);
    issueTime.complete('ZZ-2', 100_000, [{ date: '1970-01-01', hours: 0.03 }]);
    issueTime.addAgentTime('ZZ-2', 500_000, 560_000);
    const ids = ['ZZ-1', 'ZZ-2', 'ZZ-3', 'ZZ-9'];
    const open = issueTime.openOf(ids);
    const all = issueTime.allActivityOf(ids);
    for (const id of ids) {
      expect(open.get(id)).toEqual(issueTime.open(id));
      expect(all.get(id)).toEqual(issueTime.allActivity(id));
    }
    expect(open.get('ZZ-1')).toMatchObject({
      uatSpans: [[200_000, 260_000]],
      awaySpans: [[300_000, 360_000]],
      adjustMs: 30_000,
    });
    // Logged time is open no more, but it's still activity the issue had.
    expect(open.get('ZZ-2')?.spans).toEqual([[500_000, 560_000]]);
    expect(all.get('ZZ-2')?.spans).toHaveLength(2);
    expect(open.get('ZZ-9')).toEqual({
      spans: [],
      exactSpans: [],
      uatSpans: [],
      awaySpans: [],
      adjustMs: 0,
      deskDays: new Map(),
    });
    expect([...issueTime.issues(ids).keys()].sort()).toEqual(['ZZ-1', 'ZZ-2', 'ZZ-3']);
    expect(issueTime.issues(ids).get('ZZ-2')).toEqual(issueTime.issue('ZZ-2'));
    expect(issueTime.issues([]).size).toBe(0);
  });

  it("reads what a Done still held doesn't take as open only for the next Done, and cuts nothing otherwise", () => {
    const { issueTime } = repos;
    issueTime.upsertIssue({ id: 'ZZ-1', title: 'ZZ-1', url: 'u' });
    issueTime.complete('ZZ-1', 300_000, [], [], new Map(), true);
    // A time away put down after the Done: the held one takes what's before it as it logs.
    issueTime.addAwayTime('ZZ-1', [[100_000, 200_000]]);
    issueTime.addAwayTime('ZZ-1', [[250_000, 400_000]]);
    expect(issueTime.openOf(['ZZ-1'], true).get('ZZ-1')?.awaySpans).toEqual([[300_000, 400_000]]);
    expect(issueTime.open('ZZ-1').awaySpans).toEqual([
      [100_000, 200_000],
      [250_000, 400_000],
    ]);
  });

  it('takes time on an issue it keeps unless that issue is done (logged, nothing open on it since)', () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2', 'ZZ-3']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    issueTime.setWaiting('ZZ-3', 1_000);
    issueTime.addAgentTime('ZZ-2', 0, 60_000);
    issueTime.complete('ZZ-2', 100_000, [{ date: '1970-01-01', hours: 0.02 }]);
    // Kept and never logged, open or not; waiting on the person; not kept at all; done.
    expect(['ZZ-1', 'ZZ-3', 'ZZ-9', 'ZZ-2'].map((id) => issueTime.takesTime(id))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    // Desk time its logged runs billed since is the agents', not the person's: still done.
    issueTime.reworkDesk('ZZ-2', '1970-01-01', 60_000, 0, null);
    expect(issueTime.takesTime('ZZ-2')).toBe(false);
    // Time open on it again (rework): it takes more.
    issueTime.addAgentTime('ZZ-2', 200_000, 260_000);
    expect(issueTime.takesTime('zz-2 ')).toBe(true);
  });

  it('keeps a done issue closed when its desk rework nets to nothing in each month, and open when a month has a line', () => {
    const { issueTime } = repos;
    const MIN = 60_000;
    issueTime.upsertIssue({ id: 'ZZ-1', title: 'ZZ-1', url: 'u' });
    issueTime.addAgentTime('ZZ-1', 0, 60 * MIN);
    issueTime.complete('ZZ-1', 100 * MIN, [{ date: '1970-01-01', hours: 1 }]);
    const open = () => issueTime.openIssues().map((i) => i.id);
    // Two changes, each with its own row: one took 15 minutes off, the other put back 15 and 10 seconds.
    issueTime.reworkDesk('ZZ-1', '1970-01-01', -15 * MIN, 1, 'ZZ-2');
    expect(open()).toEqual(['ZZ-1']);
    issueTime.reworkDesk('ZZ-1', '1970-01-01', 15 * MIN + 10_000, 2, null);
    expect(open()).toEqual([]);
    // Nets to nothing over both months, but each month has its line.
    issueTime.reworkDesk('ZZ-1', '1970-02-01', 30 * MIN, 3, null);
    issueTime.reworkDesk('ZZ-1', '1970-01-01', -30 * MIN, 3, null);
    expect(open()).toEqual(['ZZ-1']);
  });

  it('has each claim a line netted give up its share of what an invoiced entry kept', () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2', 'ZZ-3']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    const MIN = 60_000;
    // Two claims took 15 minutes each off ZZ-1, and a change with none billed it 15 more: a line of -0.25 h.
    issueTime.reworkDesk('ZZ-1', '1970-01-01', -15 * MIN, 1, 'ZZ-2');
    issueTime.reworkDesk('ZZ-1', '1970-01-01', -15 * MIN, 1, 'ZZ-3');
    issueTime.reworkDesk('ZZ-1', '1970-01-01', 15 * MIN, 2, null);
    const entry = issueTime.complete('ZZ-1', 100_000, [{ date: '1970-01-01', hours: -0.25 }]);
    issueTime.setHarvestIds(entry.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
    const desk = (id: string) => issueTime.open(id).deskDays.get('1970-01-01');
    expect([desk('ZZ-1'), desk('ZZ-2'), desk('ZZ-3')]).toEqual([undefined, -7.5 * MIN, -7.5 * MIN]);
  });

  it("cuts the UAT timer's time off only the issue named, splitting rows it cuts through", () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    issueTime.addPersonTime('ZZ-1', [[0, 600_000]], 'uat');
    issueTime.addPersonTime('ZZ-2', [[700_000, 900_000]], 'uat');
    issueTime.dropUat('ZZ-1', 120_000, 800_000);
    expect(issueTime.open('ZZ-1').uatSpans).toEqual([[0, 120_000]]);
    expect(issueTime.open('ZZ-2').uatSpans).toEqual([[700_000, 900_000]]);
    issueTime.dropUat('ZZ-2', 750_000, 800_000);
    expect(issueTime.open('ZZ-2').uatSpans).toEqual([
      [700_000, 750_000],
      [800_000, 900_000],
    ]);
  });

  it('gives desk time from as far back as runs not saved yet start, when that is before any saved run', () => {
    const { issueTime, personTime } = repos;
    const H = 3_600_000;
    // Hours into a local day, so the person's time is never split at midnight.
    const day = new Date(2026, 11, 3).getTime();
    const h = (n: number) => day + n * H;
    issueTime.upsertIssue({ id: 'ZZ-1', title: 'Shed', url: 'u' });
    // Nothing saved: nothing to work out, unless a run under way says from when.
    personTime.add([[h(7), h(7) + 60_000]], { place: 'desk' });
    expect(issueTime.deskInputs()).toEqual({ runs: [], handsOn: [], present: [] });
    expect(issueTime.deskInputs(h(8)).present).toEqual([[h(7), h(7) + 60_000]]);
    // A run saved at 10: its inputs reach back an hour (IDLE_MS + TAIL_MS), not to 7.
    issueTime.addAgentTime('ZZ-1', h(10), h(11));
    expect(issueTime.deskInputs().present).toEqual([]);
    expect(issueTime.deskInputs(h(12))).toEqual(issueTime.deskInputs());
    expect(issueTime.deskInputs(h(8))).toMatchObject({
      runs: [{ issueId: 'ZZ-1', span: [h(10), h(11)], open: true }],
      present: [[h(7), h(7) + 60_000]],
    });
  });

  it('gives "at my desk" only within the time asked about, and undoes only that, keeping desk time it joined', () => {
    const { personTime } = repos;
    const T = new Date(2026, 11, 3, 10).getTime();
    const M = 60_000;
    const desk = () =>
      personTime
        .deskIn(T, T + 100 * M)
        .map(([a, b]) => [a - T, b - T])
        .sort((a, b) => a[0]! - b[0]!);
    const at = (spans: Array<[number, number]>) => spans.map(([a, b]): [number, number] => [T + a, T + b]);
    personTime.add(at([[0, 10 * M]]), { place: 'desk' });
    personTime.add(at([[10 * M, 40 * M]]), { place: 'desk' }); // Joins the row before.
    personTime.add(at([[40 * M, 50 * M]]), { place: 'desk' }); // And the one after it.
    personTime.add(at([[60 * M, 70 * M]]), { place: 'desk' });
    personTime.add(at([[10 * M, 40 * M]]), { place: 'loose' });
    expect(desk()).toEqual([
      [0, 50 * M],
      [60 * M, 70 * M],
    ]);
    expect(personTime.deskIn(T + 10 * M, T + 40 * M)).toEqual(at([[10 * M, 40 * M]]));
    personTime.removeDesk(T + 10 * M, T + 40 * M);
    expect(desk()).toEqual([
      [0, 10 * M],
      [40 * M, 50 * M],
      [60 * M, 70 * M],
    ]);
    expect(personTime.deskIn(T + 10 * M, T + 40 * M)).toEqual([]);
    // Desk time on its own within what's undone goes whole; other places stay.
    personTime.removeDesk(T + 55 * M, T + 75 * M);
    expect(desk()).toEqual([
      [0, 10 * M],
      [40 * M, 50 * M],
    ]);
    expect(repos.db.prepare("SELECT start_at, end_at FROM person_time WHERE place = 'loose'").all()).toEqual([
      { start_at: T + 10 * M, end_at: T + 40 * M },
    ]);
  });

  it("keeps issues' Linear projects, and says whose are due to be asked again (ME-205)", () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2', 'ZZ-3']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    issueTime.setProjects(
      [
        { id: 'ZZ-1', project: 'MB: 2026-Q4' },
        { id: 'ZZ-2', project: null },
        { id: 'ZZ-9', project: 'X' },
      ],
      100,
    );
    issueTime.setProjects([{ id: 'ZZ-2', project: 'WT: 2026-Q4' }], 200);
    expect(issueTime.issue('ZZ-1')).toMatchObject({ project: 'MB: 2026-Q4' });
    expect(issueTime.issue('ZZ-3')).toMatchObject({ project: null });
    expect(issueTime.issue('ZZ-9')).toBeUndefined(); // Only of issues it keeps.
    // Never told first, then the oldest told; ones told since `before` aren't due; nor ones it doesn't keep.
    expect(issueTime.projectsDue(['ZZ-2', 'ZZ-1', 'ZZ-3', 'ZZ-9'], 300)).toEqual(['ZZ-3', 'ZZ-1', 'ZZ-2']);
    expect(issueTime.projectsDue(['ZZ-2', 'ZZ-1', 'ZZ-3'], 150)).toEqual(['ZZ-3', 'ZZ-1']);
    expect(issueTime.projectsDue([], 300)).toEqual([]);
  });

  it("says when issues' time was last logged", () => {
    const { issueTime } = repos;
    for (const id of ['ZZ-1', 'ZZ-2']) issueTime.upsertIssue({ id, title: id, url: 'u' });
    issueTime.complete('ZZ-1', 100, []);
    issueTime.complete('ZZ-1', 300, []);
    expect(issueTime.loggedAt(['ZZ-1', 'ZZ-2'])).toEqual(new Map([['ZZ-1', 300]]));
    expect(issueTime.lastCompletedAt('ZZ-1')).toBe(300);
    expect(issueTime.lastCompletedAt('ZZ-2')).toBeNull();
  });

  it('keeps one UAT timer at most', () => {
    repos.issueTime.upsertIssue({ id: 'GRN-1', title: 'Header', url: 'u' });
    repos.issueTime.startUat('GRN-1', 1000);
    expect(() =>
      repos.db
        .prepare("INSERT INTO uat_timer (id, issue_id, started_at, last_seen_at) VALUES (2, 'GRN-1', 1, 1)")
        .run(),
    ).toThrow(/CHECK/);
    repos.issueTime.startUat('GRN-1', 2000); // Again: replaces it.
    expect(repos.issueTime.uatTimer()).toEqual({ issueId: 'GRN-1', startedAt: 2000, lastSeenAt: 2000 });
  });

  it('keeps agents and their chats when room_id becomes optional', () => {
    const old = oldDatabase('003', (db) =>
      db.exec(`INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r1', 'R', 'repo', '/r', 1);
        INSERT INTO agents (id, room_id, name, engine, status, created_at, permission_mode)
          VALUES ('a1', 'r1', 'Pip', 'claude', 'idle', 1, 'plan');
        INSERT INTO messages (id, agent_id, role, body_json, created_at)
          VALUES ('m1', 'a1', 'user', '{"type":"user","text":"hi"}', 1);`),
    );

    migrate(old);
    // 003 rebuilds a table with foreign keys off: they're back on after.
    expect(old.pragma('foreign_keys', { simple: true })).toBe(1);
    const upgraded = createRepos(old);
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

  it('marks a helper at creation, and keeps approvals per issue and room from a time on', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    expect(repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' }).helperFor).toBeNull();
    const h = repos.agents.create({ roomId: room.id, name: 'H', engine: 'claude', helperFor: 'QQ-9' });
    expect(repos.agents.get(h.id)?.helperFor).toBe('QQ-9');
    const decision = (issueId: string) => {
      const issue = { id: issueId, title: 'T', url: 'u' };
      return repos.asks.add(h.id, repos.threads.forIssue(issue).id, {
        kind: 'question',
        question: 'Merge?',
        settle: { room: { id: room.id, name: 'R' }, issue },
      }).id;
    };
    const d9 = decision('QQ-9');
    repos.approvals.add([{ step: 'merge', decisionId: d9, messageId: 'm' }], 10);
    repos.approvals.add([{ step: 'release', decisionId: d9, messageId: 'm' }], 20);
    repos.approvals.add([{ step: 'merge', decisionId: decision('QQ-8'), messageId: 'm' }], 20);
    // An ask's issue is stored keyed, so its approvals count for the issue however the ask wrote it.
    repos.approvals.add([{ step: 'merge', decisionId: decision(' qq-9'), messageId: 'm' }], 30);
    expect(repos.approvals.list('QQ-9', room.id, 0).map((x) => [x.step, x.createdAt])).toEqual([
      ['merge', 10],
      ['release', 20],
      ['merge', 30],
    ]);
    expect(repos.approvals.list('QQ-9', room.id, 15).map((x) => x.step)).toEqual(['release', 'merge']);
    // And when the ask is rewritten.
    repos.asks.update(d9, {
      kind: 'question',
      question: 'Merge now?',
      settle: { room: { id: room.id, name: 'R' }, issue: { id: 'qq-9 ', title: 'T', url: 'u' } },
    });
    expect(repos.approvals.list('QQ-9', room.id, 15).map((x) => x.step)).toEqual(['release', 'merge']);
    expect(() =>
      repos.db
        .prepare(
          "INSERT INTO issue_approvals (step, decision_id, message_id, created_at) VALUES ('deploy', 'd', 'm', 1)",
        )
        .run(),
    ).toThrow(/CHECK/);
  });

  it("finds an issue's latest plan in a room by any of its agents, archived ones too", () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const shed = repos.rooms.create({ name: 'S', kind: 'repo', path: '/s' });
    const a = repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' });
    const b = repos.agents.create({ roomId: room.id, name: 'B', engine: 'claude' });
    const c = repos.agents.create({ roomId: shed.id, name: 'C', engine: 'claude' });
    const issue = { id: 'QQ-1', title: 'One', url: 'https://linear.app/x/issue/QQ-1' };
    const plan = (worker: string, over: { issue?: typeof issue; phase?: 'plan' | 'work' } = {}) =>
      repos.delegations.create({
        leadAgentId: 'l',
        workerAgentId: worker,
        goalId: 'g',
        task: 't',
        phase: 'plan',
        issue,
        ...over,
      });
    expect(repos.delegations.latestPlan('QQ-1', room.id)).toBeUndefined();
    plan(a.id);
    const second = plan(b.id);
    plan(a.id, { phase: 'work' });
    plan(a.id, { issue: { ...issue, id: 'QQ-2' } });
    plan(c.id);
    expect(repos.delegations.latestPlan('QQ-1', room.id)?.id).toBe(second.id);
    repos.agents.archive(b.id);
    expect(repos.delegations.latestPlan('QQ-1', room.id)?.id).toBe(second.id);
  });

  it('stores every issue id as issueKey has it: hand-outs, helpers and queued work', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const w = repos.agents.create({ roomId: room.id, name: 'W', engine: 'claude', helperFor: ' qq-9' });
    expect(repos.agents.get(w.id)?.helperFor).toBe('QQ-9');
    const issue = { id: 'qq-3 ', title: 'Three', url: 'u' };
    const d = repos.delegations.create({
      leadAgentId: 'l',
      workerAgentId: w.id,
      goalId: 'g',
      task: 't',
      issue,
    });
    expect(d.issue?.id).toBe('QQ-3');
    repos.delegations.create({
      leadAgentId: 'l',
      workerAgentId: w.id,
      goalId: 'g',
      task: 't',
      phase: 'plan',
      draft: 'x',
    });
    repos.delegations.giveIssue('x', { ...issue, id: 'qq-4' });
    expect(repos.delegations.latestPlan('QQ-4', room.id)?.issue?.id).toBe('QQ-4');
    // Done under its keyed id, it's out of flight however the hand-out had it.
    repos.issueTime.upsertIssue(issue);
    repos.issueTime.complete('QQ-3', Date.now() + 1_000, []);
    expect(repos.delegations.issuesInFlight().map((f) => f.issue?.id)).toEqual(['QQ-4']);
    const q = repos.workQueue.add(room.id, { task: 't', engine: 'claude', goalId: 'g', issue });
    expect(repos.workQueue.get(q.id)?.args).toMatchObject({ issue: { id: 'QQ-3' } });
    repos.workQueue.remove(q.id);
    repos.workQueue.restore({ ...q, args: { ...q.args, issue } });
    expect(repos.workQueue.get(q.id)?.args).toMatchObject({ issue: { id: 'QQ-3' } });
  });

  it('has tasks paused before resume times were kept carry on at the next start', () => {
    const old = oldDatabase('020', (db) => {
      db.exec(`INSERT INTO delegations (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at) VALUES
        ('p', 'lead', 'w', 'g', 'x', 'paused', 50), ('d', 'lead', 'w', 'g', 'x', 'done', 50);`);
    });
    const before = Date.now() - 1_000;
    migrate(old);
    const upgraded = createRepos(old);
    expect(upgraded.delegations.get('p')?.resumeAt).toBeGreaterThanOrEqual(before);
    expect(upgraded.delegations.get('p')?.resumeAt).toBeLessThanOrEqual(Date.now());
    expect(upgraded.delegations.get('d')?.resumeAt).toBeNull();
    upgraded.db.close();
  });

  it('keeps when the person was last seen, never moving it back', () => {
    expect(repos.issueTime.seen(1000)).toBeNull();
    expect(repos.issueTime.seen(5000)).toBe(1000);
    expect(repos.issueTime.seen(3000)).toBe(5000); // An older moment doesn't move it back.
    expect(repos.issueTime.seen(6000)).toBe(5000);
    expect(() => repos.db.prepare('INSERT INTO presence (id, last_seen_at) VALUES (2, 1)').run()).toThrow(
      /CHECK/,
    );
  });

  it('keeps when a paused task carries on, until it does or is cancelled', () => {
    const make = () =>
      repos.delegations.create({ leadAgentId: 'l', workerAgentId: 'w', goalId: 'g', task: 'Do it' });
    const done = make();
    repos.delegations.finish(done.id, 'done', 'Done.', 5_000);
    expect(repos.delegations.get(done.id)?.resumeAt).toBeNull();
    const a = make();
    const b = make();
    repos.delegations.finish(a.id, 'paused', null, 5_000);
    repos.delegations.finish(b.id, 'paused', null, 9_000);
    expect(repos.delegations.paused().map((d) => [d.id, d.resumeAt])).toEqual([
      [a.id, 5_000],
      [b.id, 9_000],
    ]);
    repos.delegations.postpone(a.id, 7_000);
    expect(repos.delegations.get(a.id)?.resumeAt).toBe(7_000);

    expect(repos.delegations.resume(a.id)).toBe(true);
    expect(repos.delegations.get(a.id)).toMatchObject({ status: 'running', resumeAt: null });
    expect(repos.delegations.resume(a.id)).toBe(false);
    repos.delegations.endPaused(b.id, 'cancelled');
    expect(repos.delegations.get(b.id)).toMatchObject({ status: 'cancelled', resumeAt: null });
    expect(repos.delegations.resume(b.id)).toBe(false);
    expect(repos.delegations.paused()).toEqual([]);
  });

  describe('blocked agents (ME-125)', () => {
    let now = 1_000;
    /** A task of Pip's that ended with `status`, a millisecond after the last thing stored. */
    const task = (status: 'done' | 'failed' | 'cancelled' | 'paused' | 'running') => {
      vi.setSystemTime(++now);
      const d = repos.delegations.create({
        leadAgentId: 'l',
        workerAgentId: pip,
        goalId: 'g',
        task: 'Do it',
      });
      if (status !== 'running') repos.delegations.finish(d.id, status, null);
      return d;
    };
    const turn = (result: 'success' | 'error') => {
      vi.setSystemTime(++now);
      repos.messages.add(pip, { type: 'turn_end', result });
    };
    let pip: string;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      pip = repos.agents.create({ roomId: null, name: 'Pip', engine: 'claude' }).id;
    });
    afterEach(() => vi.useRealTimers());

    it('blocks an agent only when its last 3 tasks all failed', () => {
      task('failed');
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(true);
      // A newer task that didn't fail breaks the run.
      task('running');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
    });

    it.each(['cancelled', 'paused', 'done'] as const)("doesn't count a %s task as a failure", (status) => {
      task('failed');
      task(status);
      task('failed');
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
    });

    it("unblocks the agents that hit the old rule: a failure and two cancels (Juniper's and Bramble's)", () => {
      task('failed');
      task('cancelled');
      task('cancelled');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
    });

    it('unblocks an agent once a turn of its succeeds after its last failed task', () => {
      turn('success'); // Before the run: doesn't count.
      task('failed');
      task('failed');
      task('failed');
      turn('error');
      expect(repos.delegations.blocked(pip, 3)).toBe(true);
      turn('success');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
    });

    it('counts only failures after its last success: a success in between breaks the run', () => {
      task('failed');
      task('failed');
      turn('success');
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
    });

    it('unblocks an agent whose failed tasks the person let go of, and counts only failures after', () => {
      task('done');
      for (let i = 0; i < 3; i++) task('failed');
      expect(repos.delegations.releaseFailed(pip, now)).toBe(3);
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
      expect(repos.delegations.list({ workerAgentId: pip })[0]?.releasedAt).toBe(now);
      task('failed');
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(false);
      task('failed');
      expect(repos.delegations.blocked(pip, 3)).toBe(true);
      expect(repos.delegations.releaseFailed(pip, now)).toBe(3);
      expect(repos.delegations.releaseFailed(pip, now)).toBe(0);
    });
  });

  it('stores rooms with their repos', () => {
    const room = repos.rooms.create({ name: 'Hall', kind: 'workspace', path: '/w', repos: ['/w/a', '/w/b'] });
    expect(repos.rooms.list()).toEqual([room]);
    expect(room.repos).toEqual(['/w/a', '/w/b']);
    const updated = repos.rooms.update(room.id, { name: 'Library', repos: ['/w/c'] });
    expect(updated).toMatchObject({ name: 'Library', repos: ['/w/c'] });
  });

  it("stores an agent's worktrees of attached repos, and drops them with the agent", () => {
    const room = repos.rooms.create({ name: 'Hall', kind: 'workspace', path: '/w', repos: ['/w/a', '/w/b'] });
    const agent = repos.agents.create({ roomId: room.id, name: 'Pip', engine: 'claude' });
    expect(repos.agents.get(agent.id)?.repoWorktrees).toEqual([]);
    repos.agents.addRepoWorktrees(agent.id, [
      { repo: '/w/a', path: '/wt/pip/a' },
      { repo: '/w/b', path: '/wt/pip/b' },
    ]);
    repos.agents.removeRepoWorktree(agent.id, '/w/a');
    expect(repos.agents.get(agent.id)?.repoWorktrees).toEqual([{ repo: '/w/b', path: '/wt/pip/b' }]);
    expect(repos.agents.list().find((a) => a.id === agent.id)?.repoWorktrees).toEqual([
      { repo: '/w/b', path: '/wt/pip/b' },
    ]);
    // Detaching the repo leaves the row: the worktree may still have changes.
    repos.rooms.update(room.id, { repos: [] });
    expect(repos.agents.get(agent.id)?.repoWorktrees).toHaveLength(1);
    repos.rooms.remove(room.id);
    expect(repos.db.prepare('SELECT COUNT(*) AS n FROM agent_repo_worktrees').get()).toEqual({ n: 0 });
  });

  it("stores and clears a room's Linear source", () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    expect(room.linear).toBeNull();
    const linked = repos.rooms.update(room.id, { linear: { kind: 'project', id: 'P-QQ-23' } });
    expect(linked.linear).toEqual({ kind: 'project', id: 'P-QQ-23' });
    expect(repos.rooms.update(room.id, { name: 'S' }).linear).toEqual({ kind: 'project', id: 'P-QQ-23' });
    expect(repos.rooms.update(room.id, { linear: null }).linear).toBeNull();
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

  it('removes a room with its agents, transcripts, approvals and crew thread, keeping its other threads', () => {
    const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
    const a = repos.agents.create({ roomId: room.id, name: 'A', engine: 'claude' });
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    const hi = repos.messages.add(a.id, { type: 'user', text: 'hi' });
    const issue = { id: 'QQ-1', title: 'T', url: 'u' };
    const thread = repos.threads.create({ title: 'Garden path', roomId: room.id });
    const d = repos.asks.add(lead.id, thread.id, {
      kind: 'question',
      question: 'Merge?',
      settle: { room: { id: room.id, name: 'R' }, issue },
    });
    repos.approvals.add([{ step: 'merge', decisionId: d.id, messageId: 'm' }], 1);
    const theirs = repos.asks.add(a.id, thread.id, { kind: 'question', question: 'Which way?' });
    repos.threadLinks.add({
      messageId: hi.id,
      role: 'in',
      threadId: thread.id,
      askId: null,
      under: null,
      part: null,
    });
    const crew = repos.threads.forCrew(room.id);
    const spare = repos.messages.add(lead.id, { type: 'assistant', text: 'Two spare.' });
    repos.threadLinks.add({
      messageId: spare.id,
      role: 'in',
      threadId: crew.id,
      askId: null,
      under: null,
      part: null,
    });
    const offer = repos.asks.add(lead.id, crew.id, { kind: 'crew', agentIds: [a.id] });
    const task = repos.delegations.create({
      leadAgentId: lead.id,
      workerAgentId: a.id,
      goalId: 'g',
      task: 'Sweep the path',
      threadId: crew.id,
    });
    const note = repos.messages.add(lead.id, { type: 'assistant', text: 'Archive A?' });
    repos.threadLinks.add({
      messageId: note.id,
      role: 'asks',
      threadId: null,
      askId: offer.id,
      under: null,
      part: null,
    });

    repos.rooms.remove(room.id);
    expect(repos.db.prepare('SELECT COUNT(*) AS n FROM issue_approvals').get()).toEqual({ n: 0 });
    expect(repos.rooms.list()).toEqual([]);
    expect(repos.agents.list({ includeArchived: true }).map((x) => x.id)).toEqual([lead.id]);
    expect(repos.messages.list(a.id)).toEqual([]);
    // The crew thread goes with its offer and the links to it.
    expect(repos.threads.get(crew.id)).toBeUndefined();
    expect(repos.asks.get(offer.id)).toBeUndefined();
    expect(repos.threadLinks.of(note.id)).toEqual([]);
    expect(repos.threadLinks.of(spare.id)).toEqual([]);
    // A task tied to it stays, in no thread: its foreign key held the room up.
    expect(repos.db.prepare('SELECT thread_id FROM delegations WHERE id = ?').get(task.id)).toEqual({
      thread_id: null,
    });
    // The room's other thread stays, room and all; the removed agent's ask there is closed.
    expect(repos.threads.get(thread.id)?.roomId).toBe(room.id);
    expect(repos.asks.get(theirs.id)?.resolvedAt).not.toBeNull();
    expect(repos.asks.get(d.id)?.resolvedAt).toBeNull();
    expect(repos.threadLinks.inThread(thread.id)).toEqual([]);
  });

  it('finds an agent’s latest reply about a room', () => {
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    const add = (body: Parameters<typeof repos.messages.add>[1]) => repos.messages.add(lead.id, body);
    const hall = add({ type: 'assistant', text: 'Hall news', roomId: 'r1' });
    add({ type: 'assistant', text: 'Yard news', roomId: 'r2' });
    const last = add({ type: 'assistant', text: 'Anything else?' });
    expect(repos.messages.latest(lead.id, 'reply', 'r1')?.id).toBe(hall.id);
    expect(repos.messages.latest(lead.id, 'reply')?.id).toBe(last.id);
    expect(repos.messages.latest(lead.id, 'reply', 'r3')).toBeUndefined();
  });

  it('runs a one-off data change once, recording it, and not at all if it throws', () => {
    let runs = 0;
    expect(runOnce(repos.db, 'test-change', () => void runs++)).toBe(true);
    expect(runOnce(repos.db, 'test-change', () => void runs++)).toBe(false);
    expect(runs).toBe(1);
    expect(() =>
      runOnce(repos.db, 'failing-change', () => {
        repos.settings.set('x', 1);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(repos.settings.get('x')).toBeUndefined();
    expect(runOnce(repos.db, 'failing-change', () => undefined)).toBe(true);
  });

  it('stores settings as JSON', () => {
    expect(repos.settings.get('x')).toBeUndefined();
    repos.settings.set('x', { a: 1 });
    repos.settings.set('x', { a: 2 });
    expect(repos.settings.get('x')).toEqual({ a: 2 });
  });

  it('survives reopening the file', () =>
    onDisk((open) => {
      const first = open();
      first.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
      first.db.close();
      expect(open().rooms.list()).toHaveLength(1);
    }));

  describe('tokens used', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const today = new Date(2026, 11, 8).getTime();
    const weekStart = today - 6 * DAY;
    const t = (input: number, cacheRead = 0, cacheWrite = 0, output = 0) => ({
      input,
      cacheRead,
      cacheWrite,
      output,
    });

    it('sums today and the last 7 days, in all and per agent, the majordomo first', () => {
      const room = repos.rooms.create({ name: 'R', kind: 'repo', path: '/r' });
      const pip = repos.agents.create({ roomId: room.id, name: 'Pip', engine: 'claude' });
      const moss = repos.agents.create({ roomId: room.id, name: 'Moss', engine: 'antigravity' });
      const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
      const record = (
        agentId: string,
        engine: 'claude' | 'antigravity',
        at: number,
        models: Array<ReturnType<typeof t> & { model: string }>,
        compactions = 0,
      ) => repos.tokenUse.record({ agentId, engine, at, models, compactions });
      // A subagent's model in the same turn: the compaction goes on the main model's row only.
      record(
        pip.id,
        'claude',
        today + 1000,
        [
          { model: 'haiku', ...t(1, 0, 0, 1) },
          { model: 'opus', ...t(10, 500, 100, 20) },
        ],
        1,
      );
      record(pip.id, 'claude', today - 3 * DAY, [{ model: 'opus', ...t(5, 200, 0, 5) }]);
      record(moss.id, 'antigravity', today + 2000, [{ model: 'gemini', ...t(2000, 8000, 0, 14) }]);
      record(lead.id, 'claude', today - DAY, [{ model: 'opus', ...t(1, 100, 0, 1) }]);
      // Before the 7 days: not counted.
      record(pip.id, 'claude', weekStart - 1, [{ model: 'opus', ...t(99, 99, 99, 99) }], 5);

      const report = repos.tokenUse.report(today, weekStart);
      expect(report.today).toEqual({
        input: 2011,
        cacheRead: 8500,
        cacheWrite: 100,
        output: 35,
        compactions: 1,
      });
      expect(report.week).toEqual({
        input: 2017,
        cacheRead: 8800,
        cacheWrite: 100,
        output: 41,
        compactions: 1,
      });
      expect(report.agents.map((a) => [a.name, a.role, a.engine])).toEqual([
        ['Majordomo', 'lead', 'claude'],
        ['Moss', 'worker', 'antigravity'],
        ['Pip', 'worker', 'claude'],
      ]);
      expect(report.agents[0]?.today).toEqual({
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        compactions: 0,
      });
      expect(report.agents[2]).toMatchObject({
        today: { input: 11, cacheRead: 500, cacheWrite: 100, output: 21, compactions: 1 },
        week: { input: 16, cacheRead: 700, cacheWrite: 100, output: 26, compactions: 1 },
      });
      const rows = repos.db
        .prepare('SELECT model, compactions FROM token_use WHERE at = ?')
        .all(today + 1000);
      expect(rows).toEqual(
        expect.arrayContaining([
          { model: 'opus', compactions: 1 },
          { model: 'haiku', compactions: 0 },
        ]),
      );

      // An agent whose room was removed still counts, without its name.
      repos.rooms.remove(room.id);
      const after = repos.tokenUse.report(today, weekStart);
      expect(after.week).toEqual(report.week);
      expect(after.agents.filter((a) => a.name === null)).toHaveLength(2);
    });

    it('keeps 90 days, pruning at most once a day as turns are recorded', () => {
      const agent = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
      const record = (at: number) =>
        repos.tokenUse.record({
          agentId: agent.id,
          engine: 'claude',
          at,
          models: [{ model: 'opus', ...t(1) }],
          compactions: 0,
        });
      const count = () => (repos.db.prepare('SELECT COUNT(*) AS n FROM token_use').get() as { n: number }).n;
      record(today - 91 * DAY);
      record(today - 89 * DAY);
      record(today);
      expect(count()).toBe(2);
      // The next prune is a day later.
      record(today + DAY - 1);
      repos.db.prepare('UPDATE token_use SET at = ? WHERE at = ?').run(today - 100 * DAY, today - 89 * DAY);
      record(today + 1000);
      expect(count()).toBe(4);
      record(today + DAY);
      expect(count()).toBe(4);
    });
  });
});
