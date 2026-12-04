import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildAgentEnv } from '../env';

const run = promisify(execFile);

/**
 * Finds the person's installed CLI on PATH, so chat and the terminal run the
 * same version. On Windows only a real .exe counts: it's spawned without a
 * shell. Returns null if there isn't one.
 */
export async function findExecutable(name: string): Promise<string | null> {
  const isWin = process.platform === 'win32';
  try {
    const { stdout } = await run(isWin ? 'where' : 'which', [name], {
      env: buildAgentEnv(),
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!isWin) return candidates[0] ?? null;
    return candidates.find((c) => c.toLowerCase().endsWith('.exe')) ?? null;
  } catch {
    return null;
  }
}
