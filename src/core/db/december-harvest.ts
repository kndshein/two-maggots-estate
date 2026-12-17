// The December 2026 correction, once, inside migration 034's transaction (at
// its step line), when decemberBlocked lets it. At the merge the person sets
// Harvest to the December list: each issue's December time becomes one
// Harvest entry of the corrected hours. The issue entries here are made to say
// the same, with that entry's id, so rework on one of those issues goes onto
// its entry (logLine) rather than a new one, and what the app shows matches
// Harvest.
//
// The list is the person's billing data, so it isn't in the code: it's read
// from DECEMBER_FILE in the app's data folder, beside the database (the
// folder migrate's dataDir is). Its format (DecemberCorrection):
//
//   {
//     "snapshotAt": 1.7e12,
//     "entries": [{ "issue": "ABC-1", "date": "2026-12-09", "hours": 0.5, "harvestId": "1001" }],
//     "none": ["ABC-2"]
//   }
//
// snapshotAt is the completed_at (ms) of the issue_entries snapshot the list
// was taken from. A database with no December time logged has nothing to
// correct, so 034 is done there at once. Else, until the file is there and
// matches this database, 034 waits (migrate's ready).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { DayTime } from '../../shared/models';

type Db = Database.Database;

/** The correction's file name, in the data folder beside the database. */
export const DECEMBER_FILE = 'december-2026-correction.json';

export interface DecemberCorrection {
  /**
   * When the last issue entry in the database the correction was worked out
   * from was completed (ms): entries after it were logged since, so their
   * December time (rework, mostly) is on Harvest besides the list's.
   */
  snapshotAt: number;
  /** Each issue's one December entry on Harvest: its date, hours and Harvest entry id. */
  entries: Array<{ issue: string; date: string; hours: number; harvestId: string }>;
  /** Issues whose December entries were all deleted: no December time left. */
  none: string[];
}

const MONTH = '2026-12';
const inMonth = (d: DayTime) => d.date.startsWith(MONTH);

/** The correction in `dataDir`, or why there's none to use. */
export function readDecember(dataDir: string | undefined): DecemberCorrection | string {
  if (!dataDir) return `there's no data folder to read ${DECEMBER_FILE} from.`;
  const path = join(dataDir, DECEMBER_FILE);
  if (!existsSync(path)) return `${path} isn't there.`;
  let c: unknown;
  try {
    c = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return `${path} isn't JSON: ${(err as Error).message}`;
  }
  const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  const o = c as Partial<DecemberCorrection> | null;
  const ok =
    !!o &&
    Number.isSafeInteger(o.snapshotAt) &&
    Array.isArray(o.entries) &&
    o.entries.every(
      (e) =>
        !!e &&
        isStr(e.issue) &&
        typeof e.date === 'string' &&
        /^2026-12-\d\d$/.test(e.date) &&
        Number.isFinite(e.hours) &&
        isStr(e.harvestId),
    ) &&
    Array.isArray(o.none) &&
    o.none.every(isStr);
  return ok ? (o as DecemberCorrection) : `${path} isn't in the format december-harvest.ts gives.`;
}

type Entry = { id: string; issue_id: string; completed_at: number; days_json: string };

/** The entries the correction was worked out from: logged by its snapshot. Ones logged since stay as they are. */
const snapshotEntries = (db: Db, c: DecemberCorrection) =>
  db
    .prepare(
      'SELECT id, issue_id, completed_at, days_json FROM issue_entries WHERE completed_at <= ? ORDER BY completed_at, rowid',
    )
    .all(c.snapshotAt) as Entry[];

const byIssue = (rows: readonly Entry[]) => {
  const out = new Map<string, Array<{ id: string; days: DayTime[] }>>();
  for (const r of rows)
    out.set(r.issue_id, [
      ...(out.get(r.issue_id) ?? []),
      { id: r.id, days: JSON.parse(r.days_json) as DayTime[] },
    ]);
  return out;
};

/** Whether any issue entry has December time logged: else there's nothing for the correction to set. */
const loggedDecember = (db: Db) =>
  !!db
    .prepare(
      "SELECT 1 FROM issue_entries, json_each(issue_entries.days_json) WHERE json_extract(json_each.value, '$.date') LIKE ? LIMIT 1",
    )
    .get(`${MONTH}-%`);

/**
 * Why the correction can't run on this database, or null: migrate checks it
 * first, so one that can't neither runs, nor is backed up for, nor is marked
 * applied, and tries again next launch.
 */
export function decemberBlocked(db: Db, dataDir: string | undefined): string | null {
  // No December time logged (a new database, or one only used before or after): nothing to set.
  if (!loggedDecember(db)) return null;
  const c = readDecember(dataDir);
  if (typeof c === 'string') return c;
  const rows = snapshotEntries(db, c);
  if (!rows.some((r) => r.completed_at === c.snapshotAt))
    return `it isn't the database the correction was worked out from: none of its issue entries was completed at ${new Date(c.snapshotAt).toISOString()}.`;
  // Each issue it sets had December time logged then.
  const entries = byIssue(rows);
  const missing = c.entries
    .map((e) => e.issue)
    .filter((issue) => !entries.get(issue)?.some((e) => e.days.some(inMonth)));
  return missing.length ? `these issues have no December time logged by then: ${missing.join(', ')}.` : null;
}

/** Sets the December lines of the entries it was worked out from (once decemberBlocked says it can). */
export function alignDecember(db: Db, dataDir: string | undefined): void {
  // No December time logged (decemberBlocked let it): nothing to set.
  if (!loggedDecember(db)) return;
  const c = readDecember(dataDir);
  if (typeof c === 'string') throw new Error(`The December correction can't run: ${c}`);
  const entries = byIssue(snapshotEntries(db, c));
  const set = db.prepare('UPDATE issue_entries SET days_json = ? WHERE id = ?');
  const align = (issue: string, line: DayTime | null) => {
    const had = entries.get(issue) ?? [];
    had.forEach((e, i) => {
      // The issue's one December line goes on its latest entry then, as a done issue's time does.
      const days = [...e.days.filter((d) => !inMonth(d)), ...(line && i === had.length - 1 ? [line] : [])];
      days.sort((a, b) => a.date.localeCompare(b.date));
      if (JSON.stringify(days) !== JSON.stringify(e.days)) set.run(JSON.stringify(days), e.id);
    });
  };
  for (const { issue, date, hours, harvestId } of c.entries) align(issue, { date, hours, harvestId });
  for (const issue of c.none) align(issue, null);
}
