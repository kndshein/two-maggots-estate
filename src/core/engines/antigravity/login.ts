// Sign-in and settings checks for the Antigravity CLI (`agy`).

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

/**
 * Values of `toolPermission` that still ask. `proceed-in-sandbox` (the
 * person's choice) runs only sandboxed commands unasked; without a sandbox agy
 * asks as usual. Any other value, like `always-proceed` or one a later agy
 * adds, is refused until it's known to ask.
 */
const SAFE_TOOL_PERMISSION = new Set(['request-review', 'strict', 'proceed-in-sandbox']);

/**
 * The person's own agy settings could approve every action unchecked (say,
 * `always-proceed`), and the app can't override that per session. That's
 * not auto mode, where each action is still checked. Returns why it can't run, if so.
 * Reads only `toolPermission` from settings.json, never any credentials.
 */
export function unsafeSettings(
  file = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
): string | undefined {
  let value: unknown;
  try {
    value = (JSON.parse(readFileSync(file, 'utf8')) as { toolPermission?: unknown })?.toolPermission;
  } catch {
    return undefined; // No settings file (or one agy can't read either): agy's defaults ask.
  }
  if (value === undefined || (typeof value === 'string' && SAFE_TOOL_PERMISSION.has(value))) return undefined;
  const shown = JSON.stringify(value);
  return `Your Antigravity settings have "toolPermission": ${shown.slice(0, 100)}, which may approve every action unchecked. Two Maggots Estate only runs agents whose actions are checked, by you or by auto mode. Change it with /config in \`agy\` (or remove it from ${file}).`;
}
