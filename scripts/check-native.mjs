// Proves the native modules load inside this project's Electron (not just
// Node): opens an in-memory SQLite database and runs a command in a PTY.
// better-sqlite3 13+ and node-pty 1.1+ are N-API prebuilds, so no compiler
// is needed; if this fails after an upgrade, see the README.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electron = require('electron'); // path to the Electron binary

const probe = `
const Database = require('better-sqlite3');
const db = new Database(':memory:');
const v = db.prepare('select sqlite_version() v').get().v;
const pty = require('node-pty');
const win = process.platform === 'win32';
const p = pty.spawn(win ? 'cmd.exe' : 'sh', win ? ['/c', 'echo estate-pty'] : ['-c', 'echo estate-pty'], {});
let out = '';
p.onData((d) => (out += d));
p.onExit(({ exitCode }) => {
  if (exitCode !== 0 || !out.includes('estate-pty')) {
    console.error('node-pty: unexpected output', JSON.stringify(out), exitCode);
    process.exit(1);
  }
  console.log('better-sqlite3 ok (SQLite ' + v + '), node-pty ok, Electron ' + process.versions.electron);
  process.exit(0);
});
setTimeout(() => { console.error('node-pty: timed out'); process.exit(1); }, 15000);
`;

const res = spawnSync(electron, ['-e', probe], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
});
process.exit(res.status ?? 1);
