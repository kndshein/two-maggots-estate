// Git worktrees: each agent in a repo room works on its own branch in its own
// folder, so agents in one repo never edit the same files at once. Only `git`
// is run, with the person's own config; nothing global is changed.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { windowsHide: true, timeout: 60_000 });
  return stdout;
}

/** A branch- and folder-safe name: lower case, letters, digits and dashes. */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'agent';
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds a worktree for an agent: `<root>/<roomId>/<name>` on branch
 * `estate/<name>`, from the repo's current HEAD. A name already taken (folder
 * or branch) gets a number on the end.
 */
export async function addWorktree(opts: {
  repo: string;
  root: string;
  roomId: string;
  agentName: string;
}): Promise<{ path: string; branch: string }> {
  const base = slug(opts.agentName);
  for (let i = 1; i < 100; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const path = join(opts.root, opts.roomId, name);
    const branch = `estate/${name}`;
    if (existsSync(path) || (await branchExists(opts.repo, branch))) continue;
    try {
      await git(opts.repo, ['worktree', 'add', path, '-b', branch]);
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message;
      throw new Error(`Couldn't make a worktree for ${opts.agentName}: ${detail}`, { cause: err });
    }
    return { path, branch };
  }
  throw new Error(`Couldn't find a free worktree name for ${opts.agentName}.`);
}

/** Files with uncommitted changes in a worktree (empty if clean or gone). */
export async function uncommittedFiles(path: string): Promise<string[]> {
  if (!existsSync(path)) return [];
  const out = await git(path, ['status', '--porcelain']);
  return out
    .split(/\r?\n/)
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

/** Removes a worktree folder. Its branch (and any commits on it) is kept. */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  if (!existsSync(path)) {
    await git(repo, ['worktree', 'prune']).catch(() => undefined);
    return;
  }
  await git(repo, ['worktree', 'remove', '--force', path]);
}
