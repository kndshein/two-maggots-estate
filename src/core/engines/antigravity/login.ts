// Sign-in check for the Antigravity CLI (`agy`).

import { execFile } from 'node:child_process';
import { buildAgentEnv } from '../../env';
import type { LoginStatus, UsageLimit } from '../types';

/** Runs `agy usage` (it needs a signed-in account) and returns what it printed. */
export function runUsage(executable: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ['usage'],
      { env: buildAgentEnv(), timeout: 30_000, windowsHide: true },
      (err, stdout, stderr) => {
        const out = `${stdout}\n${stderr}`.trim();
        // Signed out, it exits non-zero but still says why.
        if (err && !out) reject(err);
        else resolve(out);
      },
    );
  });
}

const WINDOWS: Record<string, UsageLimit['window']> = { weekly: 'weekly', 'five hour': '5-hour' };

/**
 * Reads `agy usage`: per-model quota lines (model group, limit, % left, reset
 * time) when signed in, a sign-in request when not. The limits shown are
 * Gemini's, the models Antigravity agents run on by default.
 */
export function parseUsage(output: string): LoginStatus {
  if (/limit remaining/i.test(output)) {
    const limits: UsageLimit[] = [];
    for (const line of output.split(/\r?\n/)) {
      const [group = '', label = '', pct = '', reset = ''] = line.split('\t').map((c) => c.trim());
      const window = WINDOWS[label.toLowerCase().replace(/\s*limit remaining$/, '')];
      const left = /^(\d{1,3})%$/.exec(pct);
      if (!/^gemini/i.test(group) || !window || !left) continue;
      const resetsAt = Date.parse(reset);
      limits.push({
        window,
        leftPercent: Math.min(100, Number(left[1])),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      });
    }
    return { ok: true, detail: 'Signed in', limits };
  }
  if (/sign in/i.test(output)) {
    return {
      ok: false,
      signedOut: true,
      detail: 'Not signed in. Run `agy` in a terminal and sign in with your Google account.',
    };
  }
  const first = output.split(/\r?\n/).find((l) => l.trim()) ?? 'no output';
  return { ok: false, detail: `Couldn't read \`agy usage\`: ${first.slice(0, 200)}` };
}
