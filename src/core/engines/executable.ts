import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildAgentEnv } from '../env';

const run = promisify(execFile);
const isWin = process.platform === 'win32';

/** Every file on PATH a command of this name runs, first one first; none if there isn't one. */
async function onPath(name: string): Promise<string[]> {
  try {
    const { stdout } = await run(isWin ? 'where' : 'which', [name], {
      env: buildAgentEnv(),
      windowsHide: true,
    });
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Finds the person's installed CLI on PATH, so chat and the terminal run the
 * same version. On Windows only a real .exe counts: it's spawned without a
 * shell. Returns null if there isn't one.
 */
export async function findExecutable(name: string): Promise<string | null> {
  const candidates = await onPath(name);
  if (!isWin) return candidates[0] ?? null;
  return candidates.find((c) => c.toLowerCase().endsWith('.exe')) ?? null;
}

/** Whether a command of this name is on PATH, of any kind (a .cmd counts, run through the shell). */
export async function isOnPath(name: string): Promise<boolean> {
  return (await onPath(name)).length > 0;
}
