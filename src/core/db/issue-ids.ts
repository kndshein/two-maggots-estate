// Issue ids kept as issueKey has them (ME-224), once, inside migration 031's
// transaction (at its step line), before threads are made from them. Before,
// an id was kept as the majordomo wrote it, so "me-4" and "ME-4" were two
// issues, each with its own time, entries and hand-outs. Each pair becomes the
// one issue: its rows all move to it, none dropped and none copied, so no
// minute is lost or counted twice.

import type Database from 'better-sqlite3';
import { issueKey } from '../../shared/models';

type Db = Database.Database;

interface IssueRow {
  id: string;
  title: string;
  url: string;
  waiting_since: number | null;
  released_at: number | null;
  project: string | null;
  project_at: number | null;
}

/** An issue's rows, one per id that keys to it, as one: what each knew, with the latest where they differ. */
function merged(key: string, rows: readonly IssueRow[]): IssueRow {
  // The row already keyed is the one the app has been writing to since: its title and link are the newest.
  const named = rows.find((r) => r.id === key) ?? rows.at(-1)!;
  const nums = (f: (r: IssueRow) => number | null) => rows.map(f).filter((v): v is number => v !== null);
  const waits = nums((r) => r.waiting_since);
  const released = nums((r) => r.released_at);
  const project = rows
    .filter((r) => r.project_at !== null)
    .sort((a, b) => a.project_at! - b.project_at!)
    .at(-1);
  return {
    id: key,
    title: named.title,
    url: named.url,
    // Waiting on the person from the first time either was; released as of the last release.
    waiting_since: waits.length ? Math.min(...waits) : null,
    released_at: released.length ? Math.max(...released) : null,
    project: project?.project ?? null,
    project_at: project?.project_at ?? null,
  };
}

/** Rewrites a JSON column's issue ids, row by row, where `fix` changes one. */
function rewriteJson(db: Db, table: string, column: string, fix: (v: unknown) => unknown): void {
  const rows = db
    .prepare(`SELECT rowid AS rid, ${column} AS json FROM ${table} WHERE ${column} IS NOT NULL`)
    .all() as Array<{ rid: number; json: string }>;
  const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const r of rows) {
    let v: unknown;
    try {
      v = JSON.parse(r.json);
    } catch {
      continue;
    }
    const out = JSON.stringify(fix(v));
    if (out !== JSON.stringify(v)) set.run(out, r.rid);
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** An issue ({id, title, url}) with its id keyed. */
const keyedIssue = (v: unknown): unknown =>
  isObject(v) && typeof v.id === 'string' ? { ...v, id: issueKey(v.id) } : v;

export function normaliseIssueIds(db: Db): void {
  const rows = db.prepare('SELECT * FROM issues ORDER BY rowid').all() as IssueRow[];
  const byKey = new Map<string, IssueRow[]>();
  for (const r of rows) byKey.set(issueKey(r.id), [...(byKey.get(issueKey(r.id)) ?? []), r]);

  const upsert = db.prepare(
    `INSERT INTO issues (id, title, url, waiting_since, released_at, project, project_at)
     VALUES (@id, @title, @url, @waiting_since, @released_at, @project, @project_at)
     ON CONFLICT(id) DO UPDATE SET title = @title, url = @url, waiting_since = @waiting_since,
       released_at = @released_at, project = @project, project_at = @project_at`,
  );
  // Every table that names an issue by its row (foreign keys to issues).
  const moves = ['issue_entries', 'issue_time', 'uat_timer'].map((t) =>
    db.prepare(`UPDATE ${t} SET issue_id = ? WHERE issue_id = ?`),
  );
  const drop = db.prepare('DELETE FROM issues WHERE id = ?');
  for (const [key, same] of byKey) {
    if (same.every((r) => r.id === key)) continue;
    // The keyed row first, so the old rows' time and entries have it to move to.
    upsert.run(merged(key, same));
    for (const r of same) {
      if (r.id === key) continue;
      for (const m of moves) m.run(key, r.id);
      drop.run(r.id);
    }
  }

  // Ids kept in JSON and text: hand-outs, the queue, what the person's responses were on, helpers.
  rewriteJson(db, 'delegations', 'issue_json', keyedIssue);
  rewriteJson(db, 'work_queue', 'args_json', (v) =>
    isObject(v) && 'issue' in v ? { ...v, issue: keyedIssue(v.issue) } : v,
  );
  rewriteJson(db, 'person_responses', 'targets_json', (v) =>
    Array.isArray(v)
      ? v.map((t) =>
          isObject(t) && typeof t.issueId === 'string' ? { ...t, issueId: issueKey(t.issueId) } : t,
        )
      : v,
  );
  const helpers = db
    .prepare('SELECT id, helper_for FROM agents WHERE helper_for IS NOT NULL')
    .all() as Array<{
    id: string;
    helper_for: string;
  }>;
  const setHelper = db.prepare('UPDATE agents SET helper_for = ? WHERE id = ?');
  for (const h of helpers)
    if (issueKey(h.helper_for) !== h.helper_for) setHelper.run(issueKey(h.helper_for), h.id);
}
