import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../src/core/db';
import { backUp, OPENED_KEY } from '../../src/core/db/backup';

const M = '099_sample.sql';

describe('backUp', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-backup-'));
    file = join(dir, 'estate.sqlite');
    db = new Database(file);
    migrate(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const backups = () => readdirSync(dir).filter((n) => n.includes('-before-'));
  const opened = (at: number) =>
    db
      .prepare(
        'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
      )
      .run(OPENED_KEY, JSON.stringify(at));

  it('uses the one a launch that failed made, while the app hasn’t opened the database since', () => {
    const first = backUp(db, file, M, new Date(2026, 11, 16));
    expect(backUp(db, file, M, new Date(2026, 11, 17))).toBe(first);
    expect(backups()).toEqual([basename(first)]);
  });

  it('makes a new one in place of one from before the app last opened it: that one misses what changed since', () => {
    const first = backUp(db, file, M, new Date(2026, 11, 16));
    const made = new Date(2026, 11, 16, 9);
    utimesSync(first, made, made);
    opened(made.getTime() + 60_000);
    db.exec("INSERT INTO settings (key, value_json) VALUES ('since', '1')");
    const second = backUp(db, file, M, new Date(2026, 11, 17));
    expect(second).not.toBe(first);
    expect(backups()).toEqual([basename(second)]);
    const copy = new Database(second, { readonly: true });
    expect(copy.prepare("SELECT value_json FROM settings WHERE key = 'since'").pluck().get()).toBe('1');
    copy.close();
  });
});
