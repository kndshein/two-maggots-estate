// Sign-in and settings checks for the Antigravity CLI (`agy`).

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildAgentEnv } from '../../env';
import type { LoginStatus } from '../types';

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

/** Reads `agy usage`: per-model quota lines when signed in, a sign-in request when not. */
export function parseUsage(output: string): LoginStatus {
  if (/limit remaining/i.test(output)) {
    const weekly = output
      .split(/\r?\n/)
      .map((l) => l.split('\t').map((c) => c.trim()))
      .find((c) => /^gemini/i.test(c[0] ?? '') && /weekly/i.test(c[1] ?? ''));
    const left =
      weekly?.[2] && /^\d+%$/.test(weekly[2]) ? ` (Gemini: ${weekly[2]} of the weekly limit left)` : '';
    return { ok: true, detail: `Signed in${left}` };
  }
  if (/sign in/i.test(output)) {
    return {
      ok: false,
      detail: 'Not signed in. Run `agy` in a terminal and sign in with your Google account.',
    };
  }
  const first = output.split(/\r?\n/).find((l) => l.trim()) ?? 'no output';
  return { ok: false, detail: `Couldn't read \`agy usage\`: ${first.slice(0, 200)}` };
}

/** Values of `toolPermission` that let agy act without asking. */
const UNSAFE_TOOL_PERMISSION = new Set(['always-proceed', 'proceed-in-sandbox']);

/**
 * The person's own agy settings could approve actions by themselves, and the
 * app can't override that per session. Returns why it can't run, if so.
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
  if (typeof value !== 'string' || !UNSAFE_TOOL_PERMISSION.has(value)) return undefined;
  return `Your Antigravity settings have "toolPermission": "${value}", which runs actions without asking. Two Maggots Estate only runs agents that ask you first. Change it with /config in \`agy\` (or remove it from ${file}).`;
}
