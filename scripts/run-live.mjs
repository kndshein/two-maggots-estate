// Runs the adapter contract suite against the real CLIs (Claude Code and
// Antigravity) on this machine's subscription logins. Spends a little of your
// plans' usage. ESTATE_LIVE_ENGINES=claude (or antigravity) runs just one.

import { spawnSync } from 'node:child_process';

const res = spawnSync('npx', ['vitest', 'run', 'test/unit/engines/contract.test.ts', '-t', 'live'], {
  env: { ...process.env, ESTATE_LIVE: '1' },
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(res.status ?? 1);
