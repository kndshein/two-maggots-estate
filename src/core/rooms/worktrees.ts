// Git worktrees: each agent in a repo room works on its own branch in its own
// folder, so agents in one repo never edit the same files at once. Only `git`
// is run, with the person's own config; nothing global is changed.
//
// All worktrees of a repo share its `.git` (config, refs, worktree list), and
// git takes a lock file for each change there and fails, not waits, if it's
// held. So the app makes its own changes to a repo one at a time (exclusive).
// An agent's or the person's own git can still hold a lock the app needs: the
// change that would leave a half-made branch then (its upstream, in the
// config) is retried; others fail with git's error, and can be tried again.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { realFolder } from './room-registry';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { windowsHide: true, timeout: 60_000 });
  return stdout;
}

const stderrOf = (err: unknown): string => (err as { stderr?: string }).stderr ?? '';

/** The end of each repo's line of changes, by its real path (as rooms store it). */
const lines = new Map<string, Promise<void>>();

/** Runs `fn` once the app's earlier changes to the same repo have ended. */
async function exclusive<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  let key: string;
  try {
    key = realFolder(repo);
  } catch {
    key = repo; // Gone: git says so itself.
  }
  const result = (lines.get(key) ?? Promise.resolve()).then(fn);
  const end = result.then(
    () => undefined,
    () => undefined,
  );
  lines.set(key, end);
  try {
    return await result;
  } finally {
    if (lines.get(key) === end) lines.delete(key);
  }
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

/**
 * Which of `refs` (full names, like `refs/heads/main`) exist, in one git call,
 * each with the ref it points at if it's symbolic ('' if not). A symbolic ref
 * whose target is gone counts as missing.
 */
async function existingRefs(repo: string, refs: string[]): Promise<Map<string, string>> {
  const out = await git(repo, ['for-each-ref', '--format=%(refname) %(symref)', ...refs]);
  const found = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const [ref, target = ''] = line.split(' ');
    // A pattern also matches refs under it (`main` matches `main/sub`).
    if (ref && refs.includes(ref)) found.set(ref, target);
  }
  return found;
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await existingRefs(repo, [ref])).has(ref);
}

/**
 * Adds a worktree for an agent: `<root>/<roomId>/<name>` on branch
 * `estate/<name>`, from the repo's current HEAD. A name already taken (folder
 * or branch) gets a number on the end.
 */
export function addWorktree(opts: {
  repo: string;
  root: string;
  roomId: string;
  agentName: string;
}): Promise<{ path: string; branch: string }> {
  return exclusive(opts.repo, async () => {
    const base = slug(opts.agentName);
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      const path = join(opts.root, opts.roomId, name);
      const branch = `estate/${name}`;
      if (existsSync(path) || (await branchExists(opts.repo, branch))) continue;
      try {
        await git(opts.repo, ['worktree', 'add', path, '-b', branch]);
      } catch (err) {
        // Taken since the check, outside the app (the folder or the branch): git checks both before making either.
        if (/already exists/.test(stderrOf(err))) continue;
        const detail = stderrOf(err).trim() || (err as Error).message;
        throw new Error(`Couldn't make a worktree for ${opts.agentName}: ${detail}`, { cause: err });
      }
      return { path, branch };
    }
    throw new Error(`Couldn't find a free worktree name for ${opts.agentName}.`);
  });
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
    if (/couldn't find remote ref/.test(stderrOf(err))) return false;
    const listed = await git(repo, ['ls-remote', remote, ref]).catch(() => '');
    if (listed.trim()) throw err;
    return false;
  }
}

/**
 * Where a new branch starts: the remote's default branch (its HEAD, else
 * main or master), else the local main or master, else what the room's own
 * checkout is on. Never the worktree's own commit, which may be another
 * issue's unmerged work.
 */
async function startPoint(repo: string, remote: string | undefined): Promise<string> {
  const remoteRefs = remote ? ['HEAD', 'main', 'master'].map((n) => `refs/remotes/${remote}/${n}`) : [];
  const candidates = [...remoteRefs, 'refs/heads/main', 'refs/heads/master'];
  const found = await existingRefs(repo, candidates);
  // A remote added by hand (not cloned) has no HEAD; one cloned does, and it may name another branch (trunk).
  const head = remote ? found.get(`refs/remotes/${remote}/HEAD`) : undefined;
  if (head) return head;
  const usual = candidates.find((ref) => !ref.endsWith('/HEAD') && found.has(ref));
  return usual ?? (await git(repo, ['rev-parse', 'HEAD'])).trim();
}

/** The config lock, held by another git (an agent's `push -u`, say) while it writes. */
const CONFIG_LOCKED = /could not lock config file/;
const UPSTREAM_TRIES = 6;

/** Sets the branch's upstream, trying again while another git holds the config. */
async function setUpstream(repo: string, branch: string, upstream: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await git(repo, ['branch', `--set-upstream-to=${upstream}`, branch]);
      return;
    } catch (err) {
      if (attempt >= UPSTREAM_TRIES || !CONFIG_LOCKED.test(stderrOf(err))) throw err;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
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
  const failed = (err: unknown) =>
    new Error(`Couldn't switch to ${branch}: ${stderrOf(err).trim() || (err as Error).message}`, {
      cause: err,
    });
  const dirty = await uncommittedFiles(worktree);
  if (dirty.length) {
    throw new Error(
      `The worktree has uncommitted changes (${dirty.slice(0, 5).join(', ')}), so it can't switch to ${branch}.`,
    );
  }
  // Fetched before the repo is held: the network can take minutes, and a fetch only
  // changes remote-tracking refs, which nothing else the app does touches.
  let remote: string | undefined;
  let fetched = false;
  try {
    const remotes = (await git(repo, ['remote'])).split(/\r?\n/).filter(Boolean);
    remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (remote && !(await branchExists(repo, branch))) {
      fetched = await fetchRemoteBranch(repo, remote, branch);
      if (!fetched) await git(repo, ['fetch', remote]).catch(() => undefined);
    }
  } catch (err) {
    throw failed(err);
  }
  await exclusive(repo, async () => {
    try {
      // Checked again under the hold: another switch may have made it meanwhile.
      if (await branchExists(repo, branch)) {
        await git(worktree, ['switch', branch]);
      } else if (remote && fetched) {
        // Made, then tracked, then switched to: `switch --track` leaves the branch made but
        // untracked when the config is locked, and a second try would then switch to it as is.
        await git(repo, ['branch', '--no-track', branch, `refs/remotes/${remote}/${branch}`]);
        try {
          await setUpstream(repo, branch, `${remote}/${branch}`);
        } catch (err) {
          // Only just made, at the remote's commit (which its remote-tracking ref keeps): nothing is lost.
          await git(repo, ['branch', '-D', branch]).catch(() => undefined);
          throw err;
        }
        await git(worktree, ['switch', branch]);
      } else {
        // --no-track: the issue branch isn't the default branch's; it gets its own upstream on first push.
        await git(worktree, ['switch', '-c', branch, '--no-track', await startPoint(repo, remote)]);
      }
    } catch (err) {
      throw failed(err);
    }
    // `-d` refuses a branch not merged into the room checkout's branch (or its upstream), so no work is lost.
    if (opts.oldBranch?.startsWith('estate/')) {
      await git(repo, ['branch', '-d', opts.oldBranch]).catch(() => undefined);
    }
  });
}

/** Files with uncommitted changes in a worktree (empty if clean or gone). */
export async function uncommittedFiles(path: string): Promise<string[]> {
  if (!existsSync(path)) return [];
  // Without it, status rewrites the index under its lock, and a commit there that moment fails.
  const out = await git(path, ['--no-optional-locks', 'status', '--porcelain']);
  return out
    .split(/\r?\n/)
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

/** Removes a worktree folder. Its branch (and any commits on it) is kept. */
export function removeWorktree(repo: string, path: string): Promise<void> {
  return exclusive(repo, async () => {
    if (!existsSync(path)) {
      await git(repo, ['worktree', 'prune']).catch(() => undefined);
      return;
    }
    await git(repo, ['worktree', 'remove', '--force', path]);
  });
}
