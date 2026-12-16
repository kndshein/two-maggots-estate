// The one-off fix for ME-153 (see server-time.ts): reads what it needs from
// the database and the backed-up session logs, writes the report Papa
// confirms, and takes the confirmed time off. Run by scripts/fix-server-time.mjs,
// never by the app.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { DayTime } from '../../shared/models';
import { longRunningPart } from '../dev/serve-guard';
import { runOnce } from '../db';
import { dayOf, type Span } from './spans';
import {
  fixGroups,
  serverOnlyTime,
  type BackgroundRun,
  type GroupFix,
  type Inputs,
  type Removal,
  type StoredGroup,
} from './server-time';

type Db = Database.Database;

/** Recorded in schema_migrations, so the fix can't be applied twice. */
export const FIX_NAME = 'me-153-server-time';

export interface RunEnd {
  at: number;
  status: string;
}

/**
 * When each background run ended, from Claude Code's session logs: the
 * notification it queues for the agent. Only those records count; a tool
 * result quoting one doesn't.
 */
export function readRunEnds(dir: string): Map<string, RunEnd> {
  const ends = new Map<string, RunEnd>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.jsonl')) readLog(p);
    }
  };
  const readLog = (file: string) => {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('task-notification')) continue;
      let r: {
        type?: string;
        operation?: string;
        content?: unknown;
        attachment?: { type?: string; prompt?: unknown };
        timestamp?: string;
      };
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const text =
        r.type === 'queue-operation' && r.operation === 'enqueue'
          ? r.content
          : r.type === 'attachment' && r.attachment?.type === 'queued_command'
            ? r.attachment.prompt
            : null;
      if (typeof text !== 'string' || !text.startsWith('<task-notification>')) continue;
      const id = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
      const status = /<status>([^<]+)<\/status>/.exec(text)?.[1] ?? 'unknown';
      const at = Date.parse(r.timestamp ?? '');
      if (!id || Number.isNaN(at)) continue;
      const seen = ends.get(id);
      if (!seen || at < seen.at) ends.set(id, { at, status });
    }
  };
  walk(dir);
  return ends;
}

/**
 * Servers the serve guard doesn't take for servers: the app run from source
 * (the guard counts it as long-running, but its renderer is served by vite)
 * and scripts named for serving. A server here is what ME-153 counts as one
 * live: a job listening on a port.
 */
const MORE_SERVERS = [/\belectron-forge\s+start\b/, /\bnode\s.*serv\w*\.[cm]?js\b/];

/** A first guess at whether a run was a server, for Papa to check. */
export function looksLikeServer(run: Pick<BackgroundRun, 'tool' | 'command'>): boolean {
  if (run.tool !== 'Bash' && run.tool !== 'PowerShell') return false;
  const cmd = run.command.replace(/\s+/g, ' ');
  return MORE_SERVERS.some((re) => re.test(cmd)) || longRunningPart(cmd)?.serves === true;
}

interface MessageRow {
  agent_id: string;
  role: string;
  body_json: string;
  created_at: number;
}

/** Everything serverOnlyTime needs but the confirmed servers. */
export function loadInputs(
  db: Db,
  ends: Map<string, RunEnd>,
  from: number,
  to: number,
): Omit<Inputs, 'servers'> {
  const roles = new Map(
    (db.prepare('SELECT id, role FROM agents').all() as Array<{ id: string; role: string }>).map((a) => [
      a.id,
      a.role,
    ]),
  );
  const runs: BackgroundRun[] = [];
  const messages: Inputs['messages'] = [];
  const personAt = new Map<string, number[]>();
  const rows = db
    .prepare(
      'SELECT agent_id, role, body_json, created_at FROM messages WHERE created_at >= ? AND created_at <= ? ORDER BY created_at',
    )
    .iterate(from, to) as Iterable<MessageRow>;
  for (const m of rows) {
    const body = JSON.parse(m.body_json) as {
      type?: string;
      from?: string;
      tool?: string;
      input?: { command?: string; description?: string; run_in_background?: boolean };
      summary?: string;
      startedAt?: number;
    };
    if (roles.get(m.agent_id) !== 'worker') continue;
    // A user message with no sender is Papa's; the majordomo's to a worker names it.
    if (body.type === 'user' && !body.from)
      personAt.set(m.agent_id, [...(personAt.get(m.agent_id) ?? []), m.created_at]);
    messages.push({ agentId: m.agent_id, at: m.created_at, type: body.type ?? '' });
    if (body.type !== 'tool' || !body.input?.run_in_background) continue;
    const id = /background with ID: (\w+)|agentId: (\w+)/.exec(body.summary ?? '');
    if (!id) continue; // refused before it ran
    const taskId = id[1] ?? id[2] ?? '';
    runs.push({
      id: taskId,
      agentId: m.agent_id,
      tool: body.tool ?? '',
      command: body.input.command ?? '',
      description: body.input.description ?? '',
      start: body.startedAt ?? m.created_at,
      end: ends.get(taskId)?.at ?? null,
    });
  }
  const delegations = (
    db
      .prepare(
        "SELECT worker_agent_id, json_extract(issue_json, '$.id') AS issue_id, created_at FROM delegations ORDER BY created_at, rowid",
      )
      .all() as Array<{ worker_agent_id: string; issue_id: string | null; created_at: number }>
  ).map((d) => ({ workerAgentId: d.worker_agent_id, issueId: d.issue_id, createdAt: d.created_at }));
  const counted = new Map<string, Span[]>();
  for (const r of db
    .prepare("SELECT issue_id, start_at, end_at FROM issue_time WHERE kind = 'activity'")
    .all() as Array<{
    issue_id: string;
    start_at: number;
    end_at: number;
  }>)
    counted.set(r.issue_id, [...(counted.get(r.issue_id) ?? []), [r.start_at, r.end_at]]);
  return { runs, messages, delegations, personAt, counted, from, to };
}

/** The stored time, one group per issue's open time and per entry. */
export function storedGroups(db: Db): StoredGroup[] {
  const rows = db
    .prepare(
      'SELECT id, issue_id, kind, source, start_at, end_at, adjust_ms, entry_id FROM issue_time ORDER BY id',
    )
    .all() as Array<{
    id: number;
    issue_id: string;
    kind: string;
    source: string | null;
    start_at: number;
    end_at: number;
    adjust_ms: number;
    entry_id: string | null;
  }>;
  const logged = new Map(
    (
      db.prepare('SELECT id, days_json FROM issue_entries').all() as Array<{ id: string; days_json: string }>
    ).map((e) => [e.id, JSON.parse(e.days_json) as DayTime[]]),
  );
  const groups = new Map<string, StoredGroup>();
  for (const r of rows) {
    const key = `${r.issue_id}\n${r.entry_id ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        issueId: r.issue_id,
        entryId: r.entry_id,
        rows: [],
        away: [],
        adjustMs: 0,
        logged: r.entry_id ? (logged.get(r.entry_id) ?? []) : null,
      };
      groups.set(key, g);
    }
    if (r.kind === 'activity' && r.source === 'away') g.away.push([r.start_at, r.end_at]);
    else if (r.kind === 'activity') g.rows.push({ id: r.id, span: [r.start_at, r.end_at] });
    else g.adjustMs += r.adjust_ms;
  }
  return [...groups.values()];
}

export interface Plan {
  removals: Removal[];
  fixes: GroupFix[];
}

export function plan(
  db: Db,
  inputs: Omit<Inputs, 'servers'>,
  servers: ReadonlySet<string>,
  now: number,
): Plan {
  const removals = serverOnlyTime({ ...inputs, servers });
  return { removals, fixes: fixGroups(storedGroups(db), removals, now) };
}

/** What comes off the issues' tracked time: the report's total and apply's. */
export const offMs = (result: Plan): number => result.fixes.reduce((t, f) => t + f.removedMs, 0);
export const issueCount = (result: Plan): number => new Set(result.fixes.map((f) => f.group.issueId)).size;

const time = (at: number) => {
  const d = new Date(at);
  return `${dayOf(at)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const mins = (ms: number) => `${Math.round(ms / 60_000)}m`;
const days = (ds: DayTime[] | null) => (ds?.length ? ds.map((d) => `${d.date} ${d.hours}h`).join(', ') : '–');
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 140);

/** The report Papa reads to confirm the servers, as Markdown. */
export function renderReport(
  inputs: Omit<Inputs, 'servers'>,
  servers: ReadonlySet<string>,
  result: Plan,
  names: Map<string, string>,
  issueTitles: Map<string, string>,
  sent: Map<string, number | null>,
): string {
  const out: string[] = [];
  const serverOnly = result.removals.reduce((t, r) => t + r.span[1] - r.span[0], 0);
  const flagged = result.removals.filter((r) => r.personActive);
  out.push(
    '# ME-153: time counted while only a server was running',
    '',
    `From ${time(inputs.from)} to ${time(inputs.to)} (local time). Proposed to take off: **${mins(offMs(result))}** across ${issueCount(result)} issues (section 3). The server-only stretches (section 2) add up to ${mins(serverOnly)}; the two differ because the app joins time across gaps of up to 10 minutes, so taking a stretch out can leave a gap that still counts. Flagged: ${mins(flagged.reduce((t, r) => t + r.span[1] - r.span[0], 0))} of the stretches, where Papa wrote in that agent's chat during it, so some of it may have been them reviewing (the app counted their reading for the agent's issue, and those moments can't be told apart from the agent's wait).`,
    '',
    '## 1. Background runs: which were servers?',
    '',
    'Edit `servers` in the confirm file to the ids that were servers, then set `confirmed` to true. "End" is when Claude Code reported the run ended; "not found" means no end was logged (it was probably stopped with the agent or the app), and it is taken as running until the agent next did something.',
    '',
    '| Server? | Id | Agent | Started | End | Command |',
    '|---|---|---|---|---|---|',
  );
  for (const r of inputs.runs) {
    out.push(
      `| ${servers.has(r.id) ? '**yes**' : 'no'} | ${r.id} | ${names.get(r.agentId) ?? r.agentId} | ${time(r.start)} | ${r.end ? time(r.end) : 'not found'} | ${cell(r.tool === 'Agent' ? `subagent: ${r.description}` : r.command)} |`,
    );
  }
  out.push(
    '',
    '## 2. Server-only stretches',
    '',
    'Stretches under half a minute are left out of this list but counted in the totals.',
    '',
    '| Issue | Agent | From | To | Minutes | Servers up | Flagged |',
    '|---|---|---|---|---|---|---|',
  );
  for (const r of result.removals) {
    if (r.span[1] - r.span[0] < 30_000) continue;
    out.push(
      `| ${r.issueId} | ${names.get(r.agentId) ?? r.agentId} | ${time(r.span[0])} | ${time(r.span[1])} | ${mins(r.span[1] - r.span[0])} | ${r.runIds.join(', ')} | ${r.personActive ? 'Papa wrote during it' : ''} |`,
    );
  }
  out.push(
    '',
    '## 3. Per issue, per day',
    '',
    'Hours per day before and after, worked out the way the app does (time joined across gaps of up to 10 minutes). For a done issue, "Logged" is what was handed over for Harvest and "Logged after" is that less what comes off each day: a sent entry needs the same change made in Harvest by hand.',
    '',
    '| Issue | Status | Before | After | Logged | Logged after | Off |',
    '|---|---|---|---|---|---|---|',
  );
  for (const f of result.fixes) {
    const g = f.group;
    const status = !g.entryId ? 'open' : sent.get(g.entryId) ? 'done, sent to Harvest' : 'done, not sent yet';
    out.push(
      `| ${g.issueId} ${cell(issueTitles.get(g.issueId) ?? '')} | ${status} | ${days(f.before)} | ${days(f.after)} | ${g.entryId ? days(g.logged) : ''} | ${g.entryId ? days(f.logged) : ''} | ${mins(f.removedMs)} |`,
    );
  }
  return `${out.join('\n')}\n`;
}

/**
 * Takes the time off, once: activity rows trimmed (split where a stretch came
 * off their middle, deleted when nothing is left) and each touched entry's
 * logged days lowered by what came off them.
 */
export function applyFix(db: Db, result: Plan): boolean {
  return runOnce(db, FIX_NAME, () => {
    const del = db.prepare('DELETE FROM issue_time WHERE id = ?');
    const set = db.prepare('UPDATE issue_time SET start_at = ?, end_at = ? WHERE id = ?');
    const cols = (db.prepare('PRAGMA table_info(issue_time)').all() as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((c) => c !== 'id')
      .join(', ');
    const copy = db.prepare(`INSERT INTO issue_time (${cols}) SELECT ${cols} FROM issue_time WHERE id = ?`);
    const days = db.prepare('UPDATE issue_entries SET days_json = ? WHERE id = ?');
    for (const f of result.fixes) {
      for (const r of f.rows) {
        const [first, ...rest] = r.spans as Span[];
        if (!first) {
          del.run(r.id);
          continue;
        }
        for (const [s, e] of rest) set.run(s, e, Number(copy.run(r.id).lastInsertRowid));
        set.run(first[0], first[1], r.id);
      }
      if (f.group.entryId && f.logged) days.run(JSON.stringify(f.logged), f.group.entryId);
    }
  });
}
