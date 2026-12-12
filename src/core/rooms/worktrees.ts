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

async function git(cwd: string, args: string[], timeout = 60_000): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { windowsHide: true, timeout });
  return stdout;
}

const stderrOf = (err: unknown): string => (err as { stderr?: string }).stderr ?? '';

/** Why a git run failed, in a line: git's first, else that it was stopped for taking too long. */
function reasonOf(err: unknown): string {
  const line = stderrOf(err)
    .split(/\r?\n/)
    .find((l) => l.trim());
  if (line) return line.trim();
  return (err as { killed?: boolean }).killed ? 'no answer in time' : (err as Error).message;
}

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

/** What fetching an issue's branch found: unreachable says why. */
type Fetched = { found: 'fetched' } | { found: 'missing' } | { found: 'unreachable'; reason: string };

/** Short: the fetch has already waited, and a remote that drops packets would cost the full wait again. */
const PROBE_TIMEOUT = 15_000;

/**
 * Fetches `branch` from the remote into its remote-tracking ref, in one round
 * trip when it's there. Says whether the remote answered without it
 * (missing) or couldn't be read at all (unreachable: down, offline, or a
 * refused login). A fetch that fails while the remote does have it (a timeout
 * mid-download, a held lock) throws: going on would use a branch without the
 * remote's work on it.
 */
async function fetchRemoteBranch(repo: string, remote: string, branch: string): Promise<Fetched> {
  // The full ref: a bare name could also match a tag. `+` as in git's own default refspec.
  const ref = `refs/heads/${branch}`;
  try {
    await git(repo, ['fetch', remote, `+${ref}:refs/remotes/${remote}/${branch}`]);
    return { found: 'fetched' };
  } catch (err) {
    // git's usual answer for a missing branch. Translated or other failures are checked below.
    if (/couldn't find remote ref/.test(stderrOf(err))) return { found: 'missing' };
    try {
      // Exits 0 only if the remote lists it.
      await git(repo, ['ls-remote', '--exit-code', remote, ref], PROBE_TIMEOUT);
    } catch (probe) {
      // 2: the remote answered, without it. Anything else (128, stopped for time): it couldn't be read.
      if ((probe as { code?: unknown }).code === 2) return { found: 'missing' };
      return { found: 'unreachable', reason: reasonOf(err) };
    }
    throw err;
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

/**
 * Sets the branch's upstream, trying again while another git holds the
 * config. `upstream` is the full ref: a short `origin/x` would mean a local
 * branch of that name, if there were one.
 */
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

/** The upstream set for a local branch ('' if none), even one whose remote ref is gone. */
async function upstreamOf(repo: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const out = await git(repo, ['for-each-ref', '--format=%(refname) %(upstream)', ref]);
  // A pattern also matches refs under it, as in existingRefs.
  const line = out.split(/\r?\n/).find((l) => l.split(' ')[0] === ref);
  return line?.split(' ')[1] ?? '';
}

/** Where the branch an agent was switched to came from. */
export interface SwitchedBranch {
  branch: string;
  /**
   * local: it was already here. remote: just fetched. last-fetch: the
   * remote-tracking ref from an earlier fetch, the remote being unreachable.
   * new: started afresh, as nowhere had it (or the remote couldn't say).
   */
  from: 'local' | 'remote' | 'last-fetch' | 'new';
  /** Why the remote couldn't be read, if it was tried and couldn't. */
  unreachable?: string;
  /** What a new branch started from: a ref (refs/remotes/origin/main) or a commit. */
  startPoint?: string;
}

/**
 * Where the branch came from, when the remote couldn't be reached and so it
 * may lack work the remote has: for the agent, and the majordomo to tell the
 * person. Undefined otherwise.
 */
export function unreachableNote(s: SwitchedBranch): string | undefined {
  if (!s.unreachable) return undefined;
  const why = `The remote couldn't be reached (${s.unreachable})`;
  if (s.from === 'last-fetch') {
    return `${why}, so ${s.branch} is the remote's copy as last fetched, and may be behind it.`;
  }
  if (s.from !== 'new') return undefined;
  const start = s.startPoint ?? '';
  const named = start.startsWith('refs/remotes/')
    ? `${start.slice('refs/remotes/'.length)} as last fetched`
    : start.startsWith('refs/heads/')
      ? start.slice('refs/heads/'.length)
      : `commit ${start.slice(0, 7)}`;
  return `${why}, so ${s.branch} is a new branch from ${named}; the remote may already have one with work on it.`;
}

/**
 * Puts an agent's worktree on a Linear issue's branch (Linear's own name for
 * it), the way /start does: the branch if it's already here; else the
 * remote's, fetched (or as last fetched, if the remote can't be reached),
 * tracking it; otherwise a new one from the remote's default branch (or the
 * local one). A local branch with no upstream gets the remote's branch as
 * its upstream, if there's a copy of it here; it isn't moved. Refuses if the
 * worktree has uncommitted changes. The agent's old estate branch is deleted
 * if git agrees it's merged.
 */
export async function switchWorktreeBranch(opts: {
  repo: string;
  worktree: string;
  branch: string;
  oldBranch: string | null;
}): Promise<SwitchedBranch> {
  const { repo, worktree, branch } = opts;
  if (opts.oldBranch === branch) return { branch, from: 'local' };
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
  let fetched: Fetched | undefined;
  try {
    const remotes = (await git(repo, ['remote'])).split(/\r?\n/).filter(Boolean);
    remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (remote && !(await branchExists(repo, branch))) {
      fetched = await fetchRemoteBranch(repo, remote, branch);
      // For a new branch's start point. Not when unreachable: it would only wait out another timeout.
      if (fetched.found === 'missing') await git(repo, ['fetch', remote]).catch(() => undefined);
    }
  } catch (err) {
    throw failed(err);
  }
  const unreachable = fetched?.found === 'unreachable' ? fetched.reason : undefined;
  return exclusive(repo, async () => {
    let switched: SwitchedBranch;
    try {
      const tracking = remote ? `refs/remotes/${remote}/${branch}` : undefined;
      const local = `refs/heads/${branch}`;
      // Checked again under the hold: another switch may have made the branch meanwhile.
      const found = await existingRefs(repo, tracking ? [local, tracking] : [local]);
      const hasCopy = tracking !== undefined && found.has(tracking);
      if (found.has(local)) {
        // Never moved, and not dropped if this fails: it may hold work of its own.
        if (hasCopy && !(await upstreamOf(repo, branch))) {
          await setUpstream(repo, branch, tracking);
        }
        await git(worktree, ['switch', branch]);
        switched = { branch, from: 'local' };
      } else if (hasCopy && fetched?.found !== 'missing') {
        // A copy the remote says it no longer has (merged and deleted, say) isn't brought back.
        // Made, then tracked, then switched to: `switch --track` leaves the branch made but
        // untracked when the config is locked, and a second try would then switch to it as is.
        await git(repo, ['branch', '--no-track', branch, tracking]);
        try {
          await setUpstream(repo, branch, tracking);
        } catch (err) {
          // Only just made, at the remote-tracking ref's commit (which that ref keeps): nothing is lost.
          await git(repo, ['branch', '-D', branch]).catch(() => undefined);
          throw err;
        }
        await git(worktree, ['switch', branch]);
        switched = { branch, from: fetched?.found === 'fetched' ? 'remote' : 'last-fetch', unreachable };
      } else {
        const start = await startPoint(repo, remote);
        // --no-track: the issue branch isn't the default branch's; it gets its own upstream on first push.
        await git(worktree, ['switch', '-c', branch, '--no-track', start]);
        switched = { branch, from: 'new', unreachable, startPoint: start };
      }
    } catch (err) {
      throw failed(err);
    }
    // `-d` refuses a branch not merged into the room checkout's branch (or its upstream), so no work is lost.
    if (opts.oldBranch?.startsWith('estate/')) {
      await git(repo, ['branch', '-d', opts.oldBranch]).catch(() => undefined);
    }
    return switched;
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
