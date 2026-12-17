// A copy of the database as it was, kept next to it before a migration that
// reworks stored data (one whose SQL has the backup line), so nothing is lost
// if the carry-over turns out wrong.
//
// SQLite makes the copy, not the file system: copying the file could miss what
// is still in its WAL, or catch it mid-write. better-sqlite3's backup() is
// asynchronous, and the database opens synchronously (openDatabase), so this
// uses VACUUM INTO: SQLite's own consistent snapshot, in one call.

import { readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type Database from 'better-sqlite3';

/** YYYY-MM-DD, local. */
function day(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

const stem = (file: string, migration: string) =>
  `${basename(file, extname(file))}-before-${migration.split('_')[0]}-`;

/** The backup's path: `estate.sqlite` before 031 on 2026-12-16 is `estate-before-031-2026-12-16.sqlite` beside it. */
export function backupPath(file: string, migration: string, at: Date): string {
  return join(dirname(file), `${stem(file, migration)}${day(at)}${extname(file)}`);
}

/** Settings key: when the app last went live on the database, its migrations run (createApp; not on hold). */
export const OPENED_KEY = 'openedAt';

/** The backups made before `migration`, on any day. */
function backupsOf(file: string, migration: string): string[] {
  const [dir, ext, start] = [dirname(file), extname(file), stem(file, migration)];
  return readdirSync(dir)
    .filter((n) => n.startsWith(start) && n.endsWith(ext))
    .map((n) => join(dir, n));
}

/**
 * Copies the database before `migration` runs; the copy's path. Throws if it
 * couldn't. A migration that failed left the database as it was (its
 * transaction rolled back) and kept the app from opening it, so the backup
 * made then still holds it: a launch that tries again uses that. Once the app
 * has gone live on it since (OPENED_KEY: a build without the migration, run
 * in between), it may have changed: a new copy replaces the old. Builds from
 * before OPENED_KEY don't write it, so a backup from before one of those ran
 * is taken as current.
 */
export function backUp(db: Database.Database, file: string, migration: string, at = new Date()): string {
  const had = backupsOf(file, migration);
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(OPENED_KEY) as
    { value_json: string } | undefined;
  const opened = row ? (JSON.parse(row.value_json) as number) : 0;
  const still = had.find((path) => statSync(path).mtimeMs >= opened);
  if (still) return still;
  const path = backupPath(file, migration, at);
  // Named as a backup only once whole: one cut off by a crash would be taken for it (backupsOf).
  const part = `${path}.part`;
  rmSync(part, { force: true }); // VACUUM INTO won't write over one a crash left.
  db.prepare('VACUUM INTO ?').run(part);
  renameSync(part, path);
  for (const old of had) if (old !== path) rmSync(old, { force: true });
  return path;
}
