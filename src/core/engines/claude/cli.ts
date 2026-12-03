import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildAgentEnv } from '../../env';

const run = promisify(execFile);

/**
 * Finds the person's installed `claude` so the app and the terminal run the
 * same version. Returns null if it isn't on PATH.
 */
export async function resolveClaudeExecutable(): Promise<string | null> {
  const isWin = process.platform === 'win32';
  try {
    const { stdout } = await run(isWin ? 'where' : 'which', ['claude'], {
      env: buildAgentEnv(),
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!isWin) return candidates[0] ?? null;
    // Prefer a real executable: the SDK spawns it directly, without a shell.
    return candidates.find((c) => c.toLowerCase().endsWith('.exe')) ?? null;
  } catch {
    return null;
  }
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
