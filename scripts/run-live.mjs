// Runs the adapter contract suite against the real Claude CLI on this
// machine's subscription login. Spends a little of your plan's usage.

import { spawnSync } from 'node:child_process';

const res = spawnSync('npx', ['vitest', 'run', 'test/unit/engines/contract.test.ts', '-t', 'live'], {
  env: { ...process.env, ESTATE_LIVE: '1' },
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(res.status ?? 1);
