// ME-153's one-off fix for time counted while an agent had only a server
// running (see src/core/time/server-time.ts).
//
//   node scripts/fix-server-time.mjs report --db <estate.sqlite> --logs <dir> --out <report.md> [--from <ms>]
//     Reads the database (read-only) and the backed-up session logs; writes the
//     report and, beside it, <report>.confirm.json listing the runs that look
//     like servers, for Papa to correct and confirm.
//   node scripts/fix-server-time.mjs apply --db <estate.sqlite> --logs <dir> --confirm <file.json>
//     With the app closed: backs the database up beside itself, then takes off
//     the time the confirmed servers account for. Applies once per database.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runnerImport } from 'vite';

/** When Papa's app first ran 0.15.0, the release that started counting background waits. */
const SINCE_0_15_0 = 1796859946815;

const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(
  rest.flatMap((a, i) => (a.startsWith('--') ? [[a.slice(2), rest[i + 1]]] : [])),
);
const need = (k) => args[k] ?? fail(`--${k} is required`);
function fail(msg) {
  console.error(msg);
  process.exit(1);
}
if (cmd !== 'report' && cmd !== 'apply')
  fail('usage: fix-server-time.mjs report|apply (see the top of the file)');

const root = resolve(fileURLToPath(import.meta.url), '../..');
const { module: fix } = await runnerImport(resolve(root, 'src/core/time/server-fix.ts'), {
  root,
  logLevel: 'error',
});

const dbFile = need('db');
const from = Number(args.from ?? SINCE_0_15_0);

function appRunning() {
  if (process.platform !== 'win32') return false;
  const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq two-maggots-estate.exe', '/NH'], {
    encoding: 'utf8',
  });
  return /two-maggots-estate\.exe/i.test(out);
}

if (cmd === 'report') {
  const out = need('out');
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  const now = Date.now();
  const inputs = fix.loadInputs(db, fix.readRunEnds(need('logs')), from, now);
  const confirmFile = `${out}.confirm.json`;
  const servers = existsSync(confirmFile)
    ? new Set(JSON.parse(readFileSync(confirmFile, 'utf8')).servers)
    : new Set(inputs.runs.filter((r) => fix.looksLikeServer(r)).map((r) => r.id));
  const result = fix.plan(db, inputs, servers, now);
  const names = new Map(
    db
      .prepare('SELECT id, name FROM agents')
      .all()
      .map((a) => [a.id, a.name]),
  );
  const titles = new Map(
    db
      .prepare('SELECT id, title FROM issues')
      .all()
      .map((i) => [i.id, i.title]),
  );
  const sent = new Map(
    db
      .prepare('SELECT id, sent_at FROM issue_entries')
      .all()
      .map((e) => [e.id, e.sent_at]),
  );
  writeFileSync(out, fix.renderReport(inputs, servers, result, names, titles, sent));
  if (!existsSync(confirmFile))
    writeFileSync(
      confirmFile,
      `${JSON.stringify({ confirmed: false, from, to: now, servers: [...servers] }, null, 2)}\n`,
    );
  db.close();
  console.log(`Wrote ${out} and ${confirmFile}.`);
} else {
  const confirm = JSON.parse(readFileSync(need('confirm'), 'utf8'));
  if (confirm.confirmed !== true)
    fail('The confirm file has "confirmed": false. Papa confirms the servers first.');
  if (appRunning()) fail('Close Two Maggots Estate first: it writes to the same database.');
  const db = new Database(dbFile, { fileMustExist: true });
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(fix.FIX_NAME))
    fail('Already applied to this database.');
  const backup = `${dbFile}.before-me-153-${Date.now()}.bak`;
  await db.backup(backup);
  // The same window the report covered, so what was confirmed is what comes off.
  const inputs = fix.loadInputs(db, fix.readRunEnds(need('logs')), confirm.from, confirm.to);
  const result = fix.plan(db, inputs, new Set(confirm.servers), confirm.to);
  fix.applyFix(db, result);
  db.close();
  const ms = result.removals.reduce((t, r) => t + r.span[1] - r.span[0], 0);
  console.log(
    `Took off ${Math.round(ms / 60_000)} minutes across ${result.fixes.length} groups. Backup: ${backup}`,
  );
}
