import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildAgentEnv } from '../../env';
import { findExecutable } from '../executable';

const run = promisify(execFile);

/** The person's installed `claude`, or null if it isn't on PATH. */
export function resolveClaudeExecutable(): Promise<string | null> {
  return findExecutable('claude');
}

/** Runs `claude auth status --json` with the stripped env and returns stdout. */
export async function runAuthStatus(executable: string): Promise<string> {
  try {
    const { stdout } = await run(executable, ['auth', 'status', '--json'], {
      env: buildAgentEnv(),
      timeout: 15_000,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    // The CLI exits non-zero when logged out but still prints the JSON.
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string' && stdout.trim()) return stdout;
    throw err;
  }
}
