import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import {
  applyFix,
  FIX_NAME,
  loadInputs,
  looksLikeServer,
  plan,
  readRunEnds,
} from '../../src/core/time/server-fix';
import { fixGroups, serverOnlyTime, type BackgroundRun, type Inputs } from '../../src/core/time/server-time';
import { intersect, subtract, union } from '../../src/core/time/spans';

const MIN = 60_000;
const T = Date.UTC(2026, 11, 10, 15); // 10:00 local in New York, well clear of midnight

function run(
  id: string,
  start: number,
  end: number | null,
  command = 'npx vite',
  agentId = 'w1',
): BackgroundRun {
  return { id, agentId, tool: 'Bash', command, description: '', start, end };
}

/** A worker on GRN-1 whose turn ends at T + 10m and who next speaks at T + 70m. */
function inputs(over: Partial<Inputs> = {}): Inputs {
  return {
    runs: [run('srv', T + 5 * MIN, null)],
    messages: [
      { agentId: 'w1', at: T, type: 'user' },
      { agentId: 'w1', at: T + 10 * MIN, type: 'turn_end' },
      { agentId: 'w1', at: T + 70 * MIN, type: 'user' },
      { agentId: 'w1', at: T + 80 * MIN, type: 'turn_end' },
    ],
    delegations: [{ workerAgentId: 'w1', issueId: 'GRN-1', createdAt: T - MIN }],
    personAt: new Map(),
    // The wait was saved as one row carried on from the turn.
    counted: new Map([['GRN-1', [[T, T + 70 * MIN]]]]),
    servers: new Set(['srv']),
    from: T - 60 * MIN,
    to: T + 120 * MIN,
    ...over,
  };
}

describe('span sets', () => {
  it('unions, intersects and subtracts', () => {
    expect(
      union([
        [5, 8],
        [1, 3],
        [3, 4],
        [9, 9],
      ]),
    ).toEqual([
      [1, 4],
      [5, 8],
    ]);
    expect(
      intersect(
        [[0, 10]],
        [
          [2, 3],
          [5, 20],
        ],
      ),
    ).toEqual([
      [2, 3],
      [5, 10],
    ]);
    expect(
      subtract(
        [
          [0, 10],
          [12, 12],
          [15, 15],
        ],
        [
          [2, 4],
          [14, 16],
        ],
      ),
    ).toEqual([
      [0, 2],
      [4, 10],
      [12, 12],
    ]);
  });
});

describe('serverOnlyTime', () => {
  it('takes off the wait with only a server running', () => {
    const [r, ...rest] = serverOnlyTime(inputs());
    expect(rest).toEqual([]);
    expect(r).toMatchObject({
      issueId: 'GRN-1',
      agentId: 'w1',
      span: [T + 10 * MIN, T + 70 * MIN],
      runIds: ['srv'],
    });
  });

  it('keeps the wait while a build or test runs beside the server', () => {
    const r = serverOnlyTime(
      inputs({
        runs: [run('srv', T + 5 * MIN, null), run('build', T + 8 * MIN, T + 30 * MIN, 'npm run build')],
      }),
    );
    expect(r.map((x) => x.span)).toEqual([[T + 30 * MIN, T + 70 * MIN]]);
  });

  it("keeps nothing it can't see was counted: the wait stops where the saved time does", () => {
    const r = serverOnlyTime(inputs({ counted: new Map([['GRN-1', [[T, T + 25 * MIN]]]]) }));
    expect(r.map((x) => x.span)).toEqual([[T + 10 * MIN, T + 25 * MIN]]);
  });

  it('leaves time another worker on the issue was working', () => {
    const other = [
      { agentId: 'w2', at: T + 20 * MIN, type: 'user' },
      { agentId: 'w2', at: T + 40 * MIN, type: 'turn_end' },
    ];
    const r = serverOnlyTime(
      inputs({
        messages: [...inputs().messages, ...other],
        delegations: [...inputs().delegations, { workerAgentId: 'w2', issueId: 'GRN-1', createdAt: T }],
      }),
    );
    expect(r.map((x) => x.span)).toEqual([
      [T + 10 * MIN, T + 20 * MIN],
      [T + 40 * MIN, T + 70 * MIN],
    ]);
  });

  it('counts nothing for a task with no issue', () => {
    const r = serverOnlyTime(
      inputs({
        delegations: [
          ...inputs().delegations,
          { workerAgentId: 'w1', issueId: null, createdAt: T + 30 * MIN },
        ],
      }),
    );
    expect(r.map((x) => x.span)).toEqual([[T + 10 * MIN, T + 30 * MIN]]);
  });

  it('ends a run with no logged end at the first turn end with nothing left running', () => {
    // The test run's end wasn't logged, so the first wait keeps its time; at
    // T + 80m the saved time stops at the turn's end, so it had ended by then
    // and the later wait, beside a new server, comes off.
    const r = serverOnlyTime(
      inputs({
        runs: [run('test', T + 6 * MIN, null, 'npx vitest run'), run('srv', T + 85 * MIN, null)],
        messages: [
          ...inputs().messages,
          { agentId: 'w1', at: T + 100 * MIN, type: 'user' },
          { agentId: 'w1', at: T + 101 * MIN, type: 'turn_end' },
        ],
        counted: new Map([
          [
            'GRN-1',
            [
              [T, T + 80 * MIN],
              [T + 100 * MIN, T + 115 * MIN],
            ],
          ],
        ]),
      }),
    );
    expect(r.map((x) => x.span)).toEqual([[T + 101 * MIN, T + 115 * MIN]]);
  });

  it('flags a stretch Papa wrote in the agent chat during', () => {
    const [r] = serverOnlyTime(inputs({ personAt: new Map([['w1', [T + 30 * MIN]]]) }));
    expect(r?.personActive).toBe(true);
  });

  it('takes off nothing when no run is a server', () => {
    expect(serverOnlyTime(inputs({ servers: new Set() }))).toEqual([]);
  });
});

describe('fixGroups', () => {
  it('splits a row, keeps the rest of the day, and lowers what an entry logged', () => {
    const removals = serverOnlyTime(inputs());
    const [fix] = fixGroups(
      [
        {
          issueId: 'GRN-1',
          entryId: 'e1',
          rows: [{ id: 1, span: [T, T + 90 * MIN] }],
          away: [],
          adjustMs: 0,
          logged: [{ date: '2026-12-10', hours: 2 }],
        },
      ],
      removals,
      T,
    );
    expect(fix?.rows).toEqual([
      {
        id: 1,
        spans: [
          [T, T + 10 * MIN],
          [T + 70 * MIN, T + 90 * MIN],
        ],
      },
    ]);
    expect(fix?.removedMs).toBe(60 * MIN);
    expect(fix?.before).toEqual([{ date: '2026-12-10', hours: 1.5 }]);
    expect(fix?.after).toEqual([{ date: '2026-12-10', hours: 0.5 }]);
    expect(fix?.logged).toEqual([{ date: '2026-12-10', hours: 1 }]);
  });

  it('leaves time away the person counted as it is: never trimmed, joined to nothing', () => {
    const removals = serverOnlyTime(inputs());
    const [fix] = fixGroups(
      [
        {
          issueId: 'GRN-1',
          entryId: null,
          rows: [{ id: 1, span: [T, T + 90 * MIN] }],
          away: [[T + 95 * MIN, T + 101 * MIN]],
          adjustMs: 0,
          logged: null,
        },
      ],
      removals,
      T,
    );
    expect(fix?.rows.map((r) => r.id)).toEqual([1]);
    expect(fix?.removedMs).toBe(60 * MIN);
    // 90 + 6 before; after, the 6 still don't join the row's end 5 minutes before them.
    expect(fix?.before).toEqual([{ date: '2026-12-10', hours: 1.6 }]);
    expect(fix?.after).toEqual([{ date: '2026-12-10', hours: 0.6 }]);
  });

  it('leaves out groups whose time comes out the same (gaps of up to 10 minutes still join)', () => {
    const removals = serverOnlyTime(inputs({ counted: new Map([['GRN-1', [[T, T + 15 * MIN]]]]) }));
    const groups = [
      {
        issueId: 'GRN-1',
        entryId: null,
        rows: [
          { id: 1, span: [T, T + 15 * MIN] as const },
          { id: 2, span: [T + 20 * MIN, T + 30 * MIN] as const },
        ],
        away: [],
        adjustMs: 0,
        logged: null,
      },
    ];
    // 10m..15m comes off the first row, but the 5m gap to the next joins anyway.
    expect(fixGroups(groups, removals, T)).toEqual([]);
  });
});

describe('looksLikeServer', () => {
  it.each([
    ['npx astro preview --port 4400', true],
    ['python -m http.server 4401 --bind 127.0.0.1', true],
    ['ESTATE_USER_DATA=x npx electron-forge start -- --remote-debugging-port=9333', true],
    ['npx vite --config vite.renderer.config.mts --port 5173', true],
    ['node "$(cygpath -w /tmp/me133/server6.cjs)" hits.log', true],
    ['npm test 2>&1 | tail -8', false],
    ['npx vitest run', false],
    ['gh pr checks 46 --watch', false],
  ])('%s', (command, expected) => {
    expect(looksLikeServer({ tool: 'Bash', command })).toBe(expected);
  });

  it('never takes a subagent for a server', () => {
    expect(looksLikeServer({ tool: 'Agent', command: 'npx vite' })).toBe(false);
  });
});

describe('readRunEnds', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const note = (id: string, status: string) =>
    `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>`;

  it('reads queued notifications, earliest first, and ignores a tool result quoting one', () => {
    dir = mkdtempSync(join(tmpdir(), 'estate-logs-'));
    mkdirSync(join(dir, 'proj', 'sub'), { recursive: true });
    const lines = [
      {
        type: 'queue-operation',
        operation: 'enqueue',
        content: note('b1', 'completed'),
        timestamp: '2026-12-10T15:20:00Z',
      },
      {
        type: 'attachment',
        attachment: { type: 'queued_command', prompt: note('b1', 'completed') },
        timestamp: '2026-12-10T15:21:00Z',
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', content: note('b2', 'killed') }] },
        timestamp: '2026-12-10T15:00:00Z',
      },
      {
        type: 'queue-operation',
        operation: 'dequeue',
        content: note('b3', 'killed'),
        timestamp: '2026-12-10T15:00:00Z',
      },
    ];
    writeFileSync(
      join(dir, 'proj', 'sub', 's.jsonl'),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot json task-notification\n`,
    );
    const ends = readRunEnds(dir);
    expect([...ends.keys()]).toEqual(['b1']);
    expect(ends.get('b1')).toEqual({ at: Date.parse('2026-12-10T15:20:00Z'), status: 'completed' });
  });
});

describe('the fix on a database', () => {
  let repos: Repos;
  afterEach(() => repos.db.close());

  /** The same story as inputs(), stored the way the app stores it. */
  function seed(): void {
    repos = createRepos(openDatabase(':memory:'));
    const db = repos.db;
    db.prepare(
      "INSERT INTO rooms (id, name, kind, path, created_at) VALUES ('r', 'Room', 'repo', 'C:/r', 0)",
    ).run();
    db.prepare(
      "INSERT INTO agents (id, room_id, name, engine, role, created_at) VALUES ('w1', 'r', 'Fern', 'claude', 'worker', 0)",
    ).run();
    db.prepare(
      "INSERT INTO delegations (id, lead_agent_id, worker_agent_id, goal_id, task, status, created_at, issue_json) VALUES ('d', 'lead', 'w1', 'g', 't', 'done', ?, ?)",
    ).run(T - MIN, JSON.stringify({ id: 'GRN-1', title: 'Header', url: 'u' }));
    const msg = db.prepare(
      'INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    msg.run('m1', 'w1', 'user', JSON.stringify({ type: 'user', text: 'go', from: 'Majordomo' }), T);
    msg.run(
      'm2',
      'w1',
      'tool',
      JSON.stringify({
        type: 'tool',
        tool: 'Bash',
        input: { command: 'npx vite', run_in_background: true },
        summary: 'Command running in background with ID: srv',
        startedAt: T + 5 * MIN,
      }),
      T + 5 * MIN,
    );
    msg.run('m3', 'w1', 'system', JSON.stringify({ type: 'turn_end', result: 'success' }), T + 10 * MIN);
    msg.run('m4', 'w1', 'user', JSON.stringify({ type: 'user', text: 'looks good' }), T + 70 * MIN);
    msg.run('m5', 'w1', 'system', JSON.stringify({ type: 'turn_end', result: 'success' }), T + 80 * MIN);
    repos.issueTime.upsertIssue({ id: 'GRN-1', title: 'Header', url: 'u' });
    repos.issueTime.addActivity('GRN-1', T, T + 80 * MIN, 'agent');
    repos.issueTime.complete('GRN-1', T + 90 * MIN, [{ date: '2026-12-10', hours: 1.33 }]);
  }

  it('reads the runs and Papa from the messages, and takes the confirmed time off once', () => {
    seed();
    const ins = loadInputs(repos.db, new Map(), T - 60 * MIN, T + 120 * MIN);
    expect(ins.runs).toEqual([run('srv', T + 5 * MIN, null)]);
    expect(ins.personAt.get('w1')).toEqual([T + 70 * MIN]);

    const result = plan(repos.db, ins, new Set(['srv']), T + 120 * MIN);
    expect(applyFix(repos.db, result)).toBe(true);
    const rows = repos.db
      .prepare('SELECT start_at, end_at, entry_id FROM issue_time ORDER BY start_at')
      .all() as Array<{
      start_at: number;
      end_at: number;
      entry_id: string;
    }>;
    expect(rows.map((r) => [r.start_at, r.end_at])).toEqual([
      [T, T + 10 * MIN],
      [T + 70 * MIN, T + 80 * MIN],
    ]);
    // The split-off row stays with the same entry.
    expect(new Set(rows.map((r) => r.entry_id)).size).toBe(1);
    expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-10', hours: 0.33 }]);
    expect(repos.db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(FIX_NAME)).toBeTruthy();

    // A second run changes nothing.
    expect(applyFix(repos.db, plan(repos.db, ins, new Set(['srv']), T + 120 * MIN))).toBe(false);
    expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-10', hours: 0.33 }]);
  });

  it('changes nothing when Papa confirms no servers', () => {
    seed();
    const ins = loadInputs(repos.db, new Map(), T - 60 * MIN, T + 120 * MIN);
    const result = plan(repos.db, ins, new Set(), T + 120 * MIN);
    expect(result.fixes).toEqual([]);
    applyFix(repos.db, result);
    expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-10', hours: 1.33 }]);
  });

  it('rolls back on failure and can be run again', () => {
    seed();
    const ins = loadInputs(repos.db, new Map(), T - 60 * MIN, T + 120 * MIN);
    const result = plan(repos.db, ins, new Set(['srv']), T + 120 * MIN);
    const broken = {
      ...result,
      fixes: [{ ...result.fixes[0]!, rows: [{ id: 1, spans: [[T + 5, T] as const] }] }],
    };
    repos.db.exec(
      "CREATE TRIGGER no_backwards BEFORE UPDATE ON issue_time WHEN NEW.end_at < NEW.start_at BEGIN SELECT RAISE(ABORT, 'backwards'); END",
    );
    expect(() => applyFix(repos.db, broken)).toThrow('backwards');
    expect(repos.db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(FIX_NAME)).toBeUndefined();
    repos.db.exec('DROP TRIGGER no_backwards');
    expect(applyFix(repos.db, result)).toBe(true);
  });
});
