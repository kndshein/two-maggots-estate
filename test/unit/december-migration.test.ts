import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, migrate, openDatabase, type MigrateOptions } from '../../src/core/db';
import { DECEMBER_FILE, type DecemberCorrection } from '../../src/core/db/december-harvest';

// Made up, as all test data is: the real list lives only in the person's data folder.
const CORRECTION: DecemberCorrection = {
  snapshotAt: 1_790_000_000_000,
  entries: [
    { issue: 'ABC-1', date: '2026-12-09', hours: 0.5, harvestId: 'H-101' },
    { issue: 'ABC-2', date: '2026-12-12', hours: 1.25, harvestId: 'H-102' },
    { issue: 'XYZ-7', date: '2026-12-15', hours: 0.1, harvestId: 'H-103' },
  ],
  none: ['ABC-3', 'XYZ-8'],
};
const DECEMBER_ENTRIES = CORRECTION.entries.map((e) => [e.issue, e.date, e.hours, e.harvestId] as const);
const DECEMBER_NONE = CORRECTION.none;
const DECEMBER_SNAPSHOT_AT = CORRECTION.snapshotAt;

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'estate-december-'));
  writeFileSync(join(dataDir, DECEMBER_FILE), JSON.stringify(CORRECTION));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));
/** migrate with the correction's folder. */
const run = (db: Database.Database, opts: MigrateOptions = {}) => migrate(db, { dataDir, ...opts });

const MIGRATIONS = join(__dirname, '../../src/core/db/migrations');
const DECEMBER = '034_december_harvest_ids.sql';

/** A database as the app left it before the December correction. */
function before(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n < DECEMBER)
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS, name), 'utf8'));
    db.prepare('INSERT INTO schema_migrations VALUES (?, 1)').run(name);
  }
  return db;
}

let n = 0;
function entry(db: Database.Database, issue: string, days: object[], at = 1000): string {
  db.prepare("INSERT OR IGNORE INTO issues (id, title, url) VALUES (?, 'Sample task', 'u')").run(issue);
  const id = `e${++n}`;
  db.prepare('INSERT INTO issue_entries (id, issue_id, completed_at, days_json) VALUES (?, ?, ?, ?)').run(
    id,
    issue,
    at,
    JSON.stringify(days),
  );
  return id;
}

const daysOf = (db: Database.Database, id: string) =>
  JSON.parse(
    db.prepare('SELECT days_json FROM issue_entries WHERE id = ?').pluck().get(id) as string,
  ) as unknown;

/** The database the correction came from: December time logged on every issue it sets, as it was then. */
function seeded(): { db: Database.Database; ids: Map<string, string> } {
  const db = before();
  const ids = new Map<string, string>();
  for (const [issue] of DECEMBER_ENTRIES)
    ids.set(issue, entry(db, issue, [{ date: '2026-12-02', hours: 1 }]));
  for (const issue of DECEMBER_NONE) ids.set(issue, entry(db, issue, [{ date: '2026-12-03', hours: 0.33 }]));
  // Its last entry then.
  entry(db, 'XYZ-9', [{ date: '2026-12-16', hours: 0.1 }], DECEMBER_SNAPSHOT_AT);
  return { db, ids };
}

describe('migration 034: the December correction', () => {
  it("makes each issue's December time its one Harvest entry, with its id, and drops the deleted ones", () => {
    const { db, ids } = seeded();
    const [issue, date, hours, harvestId] = DECEMBER_ENTRIES[0]!;
    // An issue logged twice: November stays on the first; December goes on the latest, alone.
    const first = ids.get(issue)!;
    db.prepare('UPDATE issue_entries SET days_json = ? WHERE id = ?').run(
      JSON.stringify([
        { date: '2026-11-30', hours: 0.5 },
        { date: '2026-12-01', hours: 0.2 },
      ]),
      first,
    );
    const later = entry(db, issue, [{ date: '2026-12-10', hours: 0.4 }], 2000);
    run(db);

    expect(daysOf(db, first)).toEqual([{ date: '2026-11-30', hours: 0.5 }]);
    expect(daysOf(db, later)).toEqual([{ date, hours, harvestId }]);
    for (const [i, d, h, hid] of DECEMBER_ENTRIES.slice(1))
      expect(daysOf(db, ids.get(i)!)).toEqual([{ date: d, hours: h, harvestId: hid }]);
    for (const i of DECEMBER_NONE) expect(daysOf(db, ids.get(i)!)).toEqual([]);
    // Rework on it then goes onto that Harvest entry (logLine finds an earlier December line with its id).
    expect(
      createRepos(db)
        .issueTime.entries()
        .find((e) => e.id === later)?.days[0]?.harvestId,
    ).toBe(harvestId);
  });

  it('leaves the entries logged since as they are: rework on December after the correction stays', () => {
    const { db, ids } = seeded();
    const [issue, date, hours, harvestId] = DECEMBER_ENTRIES[1]!;
    const since = entry(db, issue, [{ date: '2026-12-17', hours: 0.2 }], DECEMBER_SNAPSHOT_AT + 1);
    run(db);
    expect(daysOf(db, ids.get(issue)!)).toEqual([{ date, hours, harvestId }]);
    expect(daysOf(db, since)).toEqual([{ date: '2026-12-17', hours: 0.2 }]);
  });

  const applied = (db: Database.Database) =>
    !!db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(DECEMBER);

  it("on the database it came from with an issue's December time missing, changes nothing, says which, and tries again next time", () => {
    const { db, ids } = seeded();
    const [missing] = DECEMBER_ENTRIES.at(-1)!;
    db.prepare('UPDATE issue_entries SET days_json = ? WHERE id = ?').run(
      JSON.stringify([{ date: '2026-11-02', hours: 1 }]),
      ids.get(missing)!,
    );
    const skipped: string[] = [];
    run(db, { onSkip: (name, why) => skipped.push(`${name}: ${why}`) });
    expect(skipped).toEqual([`${DECEMBER}: these issues have no December time logged by then: ${missing}.`]);
    expect(daysOf(db, ids.get(DECEMBER_ENTRIES[0]![0])!)).toEqual([{ date: '2026-12-02', hours: 1 }]);
    expect(applied(db)).toBe(false);
    // The migrations after it still ran.
    expect(
      db.prepare('SELECT COUNT(*) FROM schema_migrations WHERE name > ?').pluck().get(DECEMBER),
    ).toBeGreaterThan(0);
    // Put right, it runs.
    db.prepare('UPDATE issue_entries SET days_json = ? WHERE id = ?').run(
      JSON.stringify([{ date: '2026-12-02', hours: 1 }]),
      ids.get(missing)!,
    );
    run(db, { onSkip: () => expect.fail('ran') });
    expect(applied(db)).toBe(true);
  });

  it("on another database with entries, changes nothing, backs nothing up, and says it isn't the one", () => {
    const db = before();
    const id = entry(db, DECEMBER_ENTRIES[0]![0], [{ date: '2026-12-02', hours: 1 }]);
    const skipped: string[] = [];
    // Nor backs it up: nothing it does changes it, and it's asked again every launch.
    run(db, { onSkip: (_, why) => skipped.push(why), backUp: (m) => expect.fail(`backed up for ${m}`) });
    expect(skipped).toEqual([
      expect.stringMatching(/^it isn't the database the correction was worked out from/),
    ]);
    expect(daysOf(db, id)).toEqual([{ date: '2026-12-02', hours: 1 }]);
    expect(applied(db)).toBe(false);
  });

  it.for([
    ['missing', null, /december-2026-correction\.json isn't there\.$/],
    ['not JSON', '{', /isn't JSON/],
    [
      'not in its format',
      JSON.stringify({ ...CORRECTION, entries: [{ issue: 'ABC-1' }] }),
      /isn't in the format/,
    ],
  ] as const)(
    'with its file %s, changes nothing, backs nothing up, says why, and runs once the file is right',
    ([, content, why]) => {
      const { db, ids } = seeded();
      const file = join(dataDir, DECEMBER_FILE);
      if (content === null) rmSync(file);
      else writeFileSync(file, content);
      const skipped: string[] = [];
      run(db, { onSkip: (_, w) => skipped.push(w), backUp: (m) => expect.fail(`backed up for ${m}`) });
      expect(skipped).toEqual([expect.stringMatching(why)]);
      expect(applied(db)).toBe(false);
      writeFileSync(file, JSON.stringify(CORRECTION));
      run(db, { onSkip: () => expect.fail('skipped') });
      expect(applied(db)).toBe(true);
      expect(daysOf(db, ids.get('ABC-2')!)).toEqual([
        { date: '2026-12-12', hours: 1.25, harvestId: 'H-102' },
      ]);
    },
  );

  it('on a database with no December time logged, is done quietly, with or without the file', () => {
    for (const file of [false, true]) {
      if (!file) rmSync(join(dataDir, DECEMBER_FILE));
      else writeFileSync(join(dataDir, DECEMBER_FILE), JSON.stringify(CORRECTION));
      const db = before();
      const id = entry(db, DECEMBER_ENTRIES[0]![0], [{ date: '2026-11-30', hours: 1 }]);
      run(db, { onSkip: (_, why) => expect.fail(`skipped: ${why}`) });
      expect(applied(db)).toBe(true);
      expect(daysOf(db, id)).toEqual([{ date: '2026-11-30', hours: 1 }]);
    }
  });

  it('does nothing on a new install, and is done', () => {
    const db = openDatabase(':memory:');
    expect(createRepos(db).issueTime.entries()).toEqual([]);
    expect(applied(db)).toBe(true);
  });
});
