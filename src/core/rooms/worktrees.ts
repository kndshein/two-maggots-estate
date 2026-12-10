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

/**
 * Fetches `branch` from the remote into its remote-tracking ref, in one round
 * trip when it's there. False if the remote doesn't have it or can't be
 * reached. A fetch that fails while the remote does have it (a timeout
 * mid-download, a held lock) throws: going on would make a new branch of the
 * same name without the remote's work on it.
 */
async function fetchRemoteBranch(repo: string, remote: string, branch: string): Promise<boolean> {
  // The full ref: a bare name could also match a tag. `+` as in git's own default refspec.
  const ref = `refs/heads/${branch}`;
  try {
    await git(repo, ['fetch', remote, `+${ref}:refs/remotes/${remote}/${branch}`]);
    return true;
  } catch (err) {
    // git's usual answer for a missing branch. Translated or other failures are checked below.
    if (/couldn't find remote ref/.test((err as { stderr?: string }).stderr ?? '')) return false;
    const listed = await git(repo, ['ls-remote', remote, ref]).catch(() => '');
    if (listed.trim()) throw err;
    return false;
  }
}

/** The remote's default branch (like `origin/main`), or null if it can't tell. */
async function remoteDefault(repo: string, remote: string): Promise<string | null> {
  const head = await git(repo, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).catch(() => '');
  const known = head.trim().replace(/^refs\/remotes\//, '');
  if (known) return known;
  // A remote added by hand (not cloned) has no HEAD: try the usual names.
  for (const name of ['main', 'master']) {
    const ok = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${name}`]).catch(
      () => '',
    );
    if (ok.trim()) return `${remote}/${name}`;
  }
  return null;
}

/**
 * Where a new branch starts when the remote's default can't be found: the
 * local main or master, else what the room's own checkout is on. Never the
 * worktree's own commit, which may be another issue's unmerged work.
 */
async function localDefault(repo: string): Promise<string> {
  for (const name of ['main', 'master']) {
    if (await branchExists(repo, name)) return name;
  }
  return (await git(repo, ['rev-parse', 'HEAD'])).trim();
}

/**
 * Puts an agent's worktree on a Linear issue's branch (Linear's own name for
 * it), the way /start does: the branch if it already exists here or on the
 * remote, otherwise a new one from the remote's default branch (or the local
 * one). Refuses if the worktree has uncommitted changes. The agent's old
 * estate branch is deleted if git agrees it's merged.
 */
export async function switchWorktreeBranch(opts: {
  repo: string;
  worktree: string;
  branch: string;
  oldBranch: string | null;
}): Promise<void> {
  const { repo, worktree, branch } = opts;
  if (opts.oldBranch === branch) return;
  const dirty = await uncommittedFiles(worktree);
  if (dirty.length) {
    throw new Error(
      `The worktree has uncommitted changes (${dirty.slice(0, 5).join(', ')}), so it can't switch to ${branch}.`,
    );
  }
  try {
    if (await branchExists(repo, branch)) {
      await git(worktree, ['switch', branch]);
    } else {
      const remotes = (await git(repo, ['remote'])).split(/\r?\n/).filter(Boolean);
      const remote = remotes.includes('origin') ? 'origin' : remotes[0];
      if (remote && (await fetchRemoteBranch(repo, remote, branch))) {
        await git(worktree, ['switch', '-c', branch, '--track', `${remote}/${branch}`]);
      } else {
        if (remote) await git(repo, ['fetch', remote]).catch(() => undefined);
        const base = (remote && (await remoteDefault(repo, remote))) || (await localDefault(repo));
        // --no-track: the issue branch isn't the default branch's; it gets its own upstream on first push.
        await git(worktree, ['switch', '-c', branch, '--no-track', base]);
      }
    }
  } catch (err) {
    const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message;
    throw new Error(`Couldn't switch to ${branch}: ${detail}`, { cause: err });
  }
  // `-d` refuses a branch not merged into the room checkout's branch (or its upstream), so no work is lost.
  if (opts.oldBranch?.startsWith('estate/')) {
    await git(repo, ['branch', '-d', opts.oldBranch]).catch(() => undefined);
  }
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
