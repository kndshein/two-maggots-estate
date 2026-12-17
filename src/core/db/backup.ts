// A copy of the database as it was, kept next to it before a migration that
// reworks stored data (one whose SQL has the backup line), so nothing is lost
// if the carry-over turns out wrong.
//
// SQLite makes the copy, not the file system: copying the file could miss what
// is still in its WAL, or catch it mid-write. better-sqlite3's backup() is
// asynchronous, and the database opens synchronously (openDatabase), so this
// uses VACUUM INTO: SQLite's own consistent snapshot, in one call.

import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type Database from 'better-sqlite3';

/** YYYY-MM-DD, local. */
function day(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/**
 * The backup's path: `estate.sqlite` before 031 on 2026-12-16 is
 * `estate-before-031-2026-12-16.sqlite` beside it. One made earlier that day
 * (a migration that failed, then ran again) is kept: this one gets -2, -3, ….
 */
export function backupPath(file: string, migration: string, at: Date): string {
  const ext = extname(file);
  const stem = `${basename(file, ext)}-before-${migration.split('_')[0]}-${day(at)}`;
  for (let n = 1; ; n++) {
    const path = join(dirname(file), `${stem}${n > 1 ? `-${n}` : ''}${ext}`);
    if (!existsSync(path)) return path;
  }
}

/** Copies the database before `migration` runs; the copy's path. Throws if it couldn't. */
export function backUp(db: Database.Database, file: string, migration: string, at = new Date()): string {
  const path = backupPath(file, migration, at);
  db.prepare('VACUUM INTO ?').run(path);
  return path;
}
