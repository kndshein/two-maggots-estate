// No real data of any kind in the repo: names, issue ids, hours, service ids,
// emails. The repo is public, and git keeps whatever lands in it forever. Tests
// and fixtures use made-up data; a one-off fix that needs real data reads it
// from a file outside the repo (as migration 034 does).
//
// This file can't list the real data it guards against (that would put it in
// the repo), so its rules match shapes only real data has. The test suite runs
// them over every tracked file (test/unit/no-real-data.test.ts, so CI does too).
//
// Real issue ids are also kept out of every line added from now on, comments
// and Markdown included (newIssueIds): the ones already in comments stay, by
// the owner's choice. Only added lines are checked, so no list of the ids
// that stay is needed: that list would be real data itself.
//
//   node scripts/real-data.mjs              every tracked file, as in the working tree, and the
//                                           lines added since the merge base with main (CI)
//   node scripts/real-data.mjs --staged     what's staged, plus the deny-list, and the lines it adds (the pre-commit hook)
//   node scripts/real-data.mjs --message F  commit message file F, plus the deny-list (the commit-msg hook)
//
// The deny-list holds what no shape can catch (client and people's names, say)
// and stays outside the repo: one entry per line, matched case-insensitively
// anywhere in a line; blank lines and lines starting with # are skipped. It's
// read from ESTATE_DENY_LIST if set, otherwise `real-data-deny-list.txt` in the
// installed app's data folder (on Windows %APPDATA%\Two Maggots Estate). With
// no file there, only the rules run.
//
// To install the hooks in a clone: `git config core.hooksPath scripts/hooks`.
//
// A finding names the file, line and rule, never the matched text: CI logs of a
// public repo are public too.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Where a match may start: not inside a word, but right after an escape like \n in a string. */
const START = String.raw`(?:(?<![\w.])|(?<=\\[nrt]))`;
/** This workspace's real Linear team keys: an id with one is a real issue. Made-up ones are like QQ-1. */
const TEAM_KEYS = ['ME', 'FL'];
/** A real issue id, or one a template string builds (a key, then `-${n}`), in any case: a branch name has it lower case. */
const ISSUE_ID = new RegExp(String.raw`${START}(?:${TEAM_KEYS.join('|')})-(?:\d+|\$\{)`, 'gi');
/** Where test data and stored data live, so a team key there is data, not a reference. */
const DATA_PATH = /^(test\/|src\/core\/db\/)/;
/** Comment markers by file type; in data files a # or a bullet is more likely a fixture's text than a comment. */
const COMMENTS = { sql: { line: '--', block: false }, default: { line: '//', block: true } };

/**
 * The code on a line, without a comment that starts or ends it, so a real
 * issue a comment names isn't taken for data. Quotes are followed, so a
 * comment marker inside a string doesn't hide what comes after it.
 */
function code(line, path) {
  const c = path.endsWith('.sql') ? COMMENTS.sql : COMMENTS.default;
  if (c.block && /^\s*(\/\*|\*)/.test(line)) return '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (line.startsWith(c.line, i)) return line.slice(0, i);
  }
  return line;
}

/**
 * A test's or group's title names the issue it covers, like a comment, so the
 * title (only) is dropped. A table like it.each([...]) is data and stays.
 */
const withoutTitle = (line) =>
  line.replace(/^(\s*(?:it|describe|test)(?:\.(?:skip|only|todo|for))?\()(['"`])(?:\\.|(?!\2).)*\2/, '$1');

/**
 * Each rule is a shape that real data has and made-up data in this repo
 * doesn't. `find(line, path)` returns how many times the line breaks it.
 */
export const RULES = [
  {
    name: 'long-number',
    why:
      'Harvest entry and project ids, and other service ids, are runs of 9 or more digits, as are ' +
      'timestamps copied out of a real database. Made-up numbers here are short or written with _ separators.',
    // Digits after a decimal point are a fraction, not an id.
    find: (line) => line.match(new RegExp(String.raw`${START}\d{9,}(?!\w|\.\d)`, 'g'))?.length ?? 0,
  },
  {
    name: 'email',
    why: "A real person's or service's address. Placeholders use example.com/.org/.net or a .test, .example, .invalid or .localhost domain.",
    find: (line) =>
      (line.match(/[\w.%+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}\b/g) ?? []).filter(
        (address) =>
          !/@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|[\w-]+\.(?:test|example|invalid|localhost))$/i.test(
            address,
          ) && !PUBLIC_ADDRESSES.has(address.toLowerCase()),
      ).length,
  },
  {
    name: 'owner-handle',
    why: "The owner's GitHub handle (package.json's author) belongs in the repo's address and authorship only; anywhere else it's personal data, like a path or a log line copied from their machine.",
    find: (line, path) =>
      OWNER_FILES.has(path) ? 0 : line.toLowerCase().split(pkg.author.name.toLowerCase()).length - 1,
  },
  {
    name: 'user-folder',
    why: "A home folder's name (after Users or home) or a Windows short name (six characters, a tilde and a digit) carries a real account's name when copied from a real machine. Tests use the placeholder names below.",
    find: (line) =>
      [...line.matchAll(/[\\/](?:users|home)[\\/]+([^\\/'"`\s:,]+)( [^\\/'"`\s:,]+)?/gi)].filter(
        ([, first, rest]) => !placeholder(first) && !placeholder(first + (rest ?? '')),
      ).length +
      // HEAD~1 is git's, not a short name.
      [...line.matchAll(/\b(?!HEAD~)[A-Z0-9]{1,6}~\d+\b/g)].filter(([short]) => !placeholder(short)).length,
  },
  {
    name: 'team-key',
    why: "ME and FL are this workspace's real Linear team keys, so an id with either is a real issue. Test data, fixtures and migrations use made-up keys (QQ-1, ABC-1). A comment or a test's title may keep a real issue it named before; a new one anywhere is new-issue-id.",
    find: (line, path) => (DATA_PATH.test(path) ? issueIds(code(withoutTitle(line), path)).length : 0),
  },
];

/** The real issue ids on a line, as issueKey has them (upper case). */
const issueIds = (line) => [...line.matchAll(ISSUE_ID)].map(([id]) => id.toUpperCase());

/** Addresses that are public by design. */
const PUBLIC_ADDRESSES = new Set(['noreply@anthropic.com', 'git@github.com']);
/** Files that are meant to name the owner: the repo's address and authorship, and git's merge messages. */
const OWNER_FILES = new Set(['README.md', 'package.json', 'src/main/app-id.ts', 'commit message']);
/** Made-up account names tests use in paths. */
const PLACEHOLDER_USERS = ['me', 'pip', 'papa', 'ada fern', 'some one', 'johndo~1'];
const placeholder = (name) => PLACEHOLDER_USERS.includes(name.toLowerCase());
/** Files no person writes: package-lock.json is npm's copy of public registry metadata. */
const SKIP = new Set(['package-lock.json']);

/**
 * Made-up values a rule would otherwise flag, each as
 * `{ path, rule, text, why }`: the file, the rule, the exact made-up text
 * allowed there, and why it can't be written another way. An entry must never
 * be real data itself: it is in the repo like everything else. (A made-up long
 * number can usually take _ separators, or be written like 1.7e12 in JSON.)
 */
export const ALLOW = [];

/** The line without the made-up text allowed for this rule here, so anything else on it is still checked. */
function withoutAllowed(allow, path, rule, line) {
  return allow
    .filter((a) => a.path === path && a.rule === rule)
    .reduce((l, a) => l.replaceAll(a.text, ''), line);
}

/** Every rule broken in `text`, the contents of the repo file at `path` (with / separators). */
export function findRealData(path, text, allow = ALLOW) {
  const found = [];
  if (SKIP.has(path)) return found;
  text.split(/\r?\n/).forEach((line, i) => {
    for (const rule of RULES) {
      if (rule.find(withoutAllowed(allow, path, rule.name, line), path) > 0)
        found.push({ path, line: i + 1, rule: rule.name });
    }
  });
  return found;
}

/** The deny-list's entries, or [] when there's no file. */
export function readDenyList(file = denyListFile()) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/** Lines of `text` holding a deny-list entry; each finding names the entry's line in the list, not the entry. */
export function findDenied(path, text, deny) {
  const lower = deny.map((d) => d.toLowerCase());
  const found = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const l = line.toLowerCase();
    lower.forEach((d, n) => {
      if (l.includes(d)) found.push({ path, line: i + 1, rule: `deny-list entry ${n + 1}` });
    });
  });
  return found;
}

function denyListFile() {
  if (process.env.ESTATE_DENY_LIST) return process.env.ESTATE_DENY_LIST;
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : (process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'));
  return appData ? join(appData, pkg.productName, 'real-data-deny-list.txt') : null;
}

const git = (...args) => gitIn(root, ...args);
const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
/** Whether a git command succeeds, without its output. */
const gitOk = (cwd, ...args) => {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
/** Binary files (fonts, images) hold no text to check. */
const isText = (buf) => !buf.subarray(0, 8000).includes(0);

/** Every tracked file's text, as in the working tree (deleted ones are skipped). */
export function trackedFiles() {
  return git('ls-files', '-z')
    .split('\0')
    .filter((p) => p && existsSync(join(root, p)))
    .map((p) => ({ path: p, buf: readFileSync(join(root, p)) }))
    .filter(({ buf }) => isText(buf))
    .map(({ path, buf }) => ({ path, text: buf.toString('utf8') }));
}

function stagedFiles() {
  return git('diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR')
    .split('\0')
    .filter(Boolean)
    .map((p) => ({ path: p, buf: execFileSync('git', ['show', `:${p}`], { cwd: root, maxBuffer: 1 << 28 }) }))
    .filter(({ buf }) => isText(buf))
    .map(({ path, buf }) => ({ path, text: buf.toString('utf8') }));
}

/**
 * A diff of every line, with no context: `+++ b/path` headers keep the paths
 * as they are, whatever characters they hold.
 */
const DIFF = [
  '-c',
  'core.quotePath=false',
  'diff',
  '-U0',
  '--no-color',
  '--no-ext-diff',
  // A file moved keeps its ids, whatever diff.renames says.
  '-M',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/**
 * What's staged, as diffs (the pre-commit hook's): from HEAD, and while a
 * merge is being committed, from the branch merged in too, since a line
 * either side already had brings in nothing new.
 */
export function stagedDiffs(cwd = root) {
  const merging = gitOk(cwd, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD');
  return [
    gitIn(cwd, ...DIFF, '--cached'),
    ...(merging ? [gitIn(cwd, ...DIFF, '--cached', 'MERGE_HEAD')] : []),
  ];
}

/** The branches added lines are counted from: the first that exists. */
const MAIN_REFS = ['origin/main', 'main'];

/**
 * The last commit before newIssueIds came in. Its branch added real ids to
 * comments before the check existed, and the owner chose to keep them, so
 * where it's in the history, a line counts as added only if it's new since
 * this too.
 */
const GUARD_FROM = '656edb559f50fcb4f103fb7eba3f833814bc0e64';

/**
 * Where the lines a change adds are counted from: the merge base with main;
 * on main itself, the last commit's first parent (a merge's whole PR).
 */
export function guardBase(cwd = root) {
  const main = MAIN_REFS.find((ref) => gitOk(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`));
  if (!main)
    throw new Error(
      'No main branch to count added lines from: fetch it (in CI, check out with fetch-depth: 0).',
    );
  const head = gitIn(cwd, 'rev-parse', 'HEAD').trim();
  const base = gitIn(cwd, 'merge-base', 'HEAD', main).trim();
  return base === head && gitOk(cwd, 'rev-parse', '--verify', '--quiet', 'HEAD^1')
    ? gitIn(cwd, 'rev-parse', 'HEAD^1').trim()
    : base;
}

/**
 * Files git doesn't track yet (and doesn't ignore), as a diff that adds every
 * line: `git diff` leaves them out, but they're the branch's too. Only plain
 * files: git lists a nested repo as a folder, and a link or a file gone by
 * now has nothing of its own to read.
 */
function untrackedDiff(cwd) {
  return gitIn(cwd, 'ls-files', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter(Boolean)
    .flatMap((p) => {
      try {
        return lstatSync(join(cwd, p)).isFile() ? [{ p, buf: readFileSync(join(cwd, p)) }] : [];
      } catch {
        return [];
      }
    })
    .filter(({ buf }) => isText(buf))
    .map(({ p, buf }) => {
      const lines = buf.toString('utf8').split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      return [`diff --git a/${p} b/${p}`, '--- /dev/null', `+++ b/${p}`, `@@ -0,0 +1,${lines.length} @@`]
        .concat(lines.map((l) => `+${l}`))
        .join('\n');
    })
    .join('\n');
}

/**
 * What this branch changes, as diffs: from guardBase, and from `from` too
 * where it's in the history (GUARD_FROM). Each takes in the working tree:
 * uncommitted changes and untracked files.
 */
export function branchDiffs(cwd = root, from = GUARD_FROM) {
  const since = [guardBase(cwd)];
  if (gitOk(cwd, 'merge-base', '--is-ancestor', from, 'HEAD')) since.push(from);
  const untracked = untrackedDiff(cwd);
  return since.map((base) => `${gitIn(cwd, ...DIFF, base)}\n${untracked}`);
}

/** A `+++ ` header's path: git quotes one with a quote or backslash in it, and ends one with a space in it with a tab. */
function diffPath(header) {
  let p = header.slice('+++ '.length).replace(/\t$/, '');
  if (p === '/dev/null') return null;
  if (p.startsWith('"'))
    try {
      p = JSON.parse(p);
    } catch {
      // Left as git wrote it: only how a finding prints.
    }
  return p.slice('b/'.length);
}

/** Takes one of `id` from a count of removed ids, if there's one left: then it isn't new. */
const take = (removed, id) => {
  const left = removed.get(id) ?? 0;
  if (left > 0) removed.set(id, left - 1);
  return left > 0;
};

/**
 * The added lines of a diff (DIFF's form) that bring in a real issue id, and
 * the ids: those the same file's removed lines don't take out, so a line
 * edited, rewrapped or moved within its file keeps the id it had. Removed
 * lines go first to the added ones in the same hunk (one change, with DIFF's
 * -U0), so when an edited line keeps an id that a new line
 * elsewhere in the file also brings, the new line is the one found.
 */
function addedIds(diff) {
  const files = [];
  let file = null;
  let change;
  let header = false;
  let line = 0;
  for (const l of diff.split(/\r?\n/)) {
    if (l.startsWith('diff --git ')) {
      file = { path: null, added: [], changes: [] };
      files.push(file);
      header = true;
    } else if (!file) continue;
    else if (header && l.startsWith('+++ ')) file.path = diffPath(l);
    else if (l.startsWith('@@')) {
      header = false;
      file.changes.push((change = { added: [], removed: new Map() }));
      line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l)?.[1] ?? 0);
    } else if (header) continue;
    else if (l.startsWith('+')) {
      const a = { line: line++, ids: issueIds(l.slice(1)) };
      file.added.push(a);
      change.added.push(a);
    } else if (l.startsWith('-'))
      for (const id of issueIds(l.slice(1))) change.removed.set(id, (change.removed.get(id) ?? 0) + 1);
  }
  const found = [];
  for (const { path, added, changes } of files) {
    if (!path || SKIP.has(path)) continue;
    for (const c of changes) for (const a of c.added) a.ids = a.ids.filter((id) => !take(c.removed, id));
    // What's left of each hunk's removals: moved within the file.
    const removed = new Map();
    for (const c of changes) for (const [id, n] of c.removed) removed.set(id, (removed.get(id) ?? 0) + n);
    for (const { line, ids } of added) {
      const fresh = ids.filter((id) => !take(removed, id));
      if (fresh.length) found.push({ path, line, ids: fresh });
    }
  }
  return found;
}

/**
 * The added lines of a diff that bring in a real issue id: one new against
 * each of the other diffs given too (the same change from another starting
 * point), in the same file. Comments, test titles and Markdown count too:
 * unlike team-key, this is about new lines only.
 */
export function newIssueIds(diff, ...alsoFrom) {
  const others = alsoFrom.map(
    (d) => new Set(addedIds(d).flatMap((f) => f.ids.map((id) => `${f.path}\n${id}`))),
  );
  return addedIds(diff)
    .filter((f) => f.ids.some((id) => others.every((o) => o.has(`${f.path}\n${id}`))))
    .map(({ path, line }) => ({ path, line, rule: 'new-issue-id' }));
}

/**
 * What git will keep of a commit message: not its # lines, nor (with
 * `git commit -v`) the diff below the scissors line, whose removed lines may
 * be the very data a commit takes out.
 */
export function commitMessage(text) {
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex((l) => /^# -+ >8 -+$/.test(l));
  return (cut < 0 ? lines : lines.slice(0, cut)).filter((l) => !l.startsWith('#')).join('\n');
}

function main(argv) {
  const deny = readDenyList();
  let found;
  if (argv[0] === '--message') {
    // Commit messages are as public as the files.
    const text = commitMessage(readFileSync(argv[1], 'utf8'));
    found = [...findRealData('commit message', text), ...findDenied('commit message', text, deny)];
  } else {
    const staged = argv[0] === '--staged';
    found = [
      ...(staged ? stagedFiles() : trackedFiles()).flatMap(({ path, text }) => [
        ...findRealData(path, text),
        ...(staged ? findDenied(path, text, deny) : []),
      ]),
      ...newIssueIds(...(staged ? stagedDiffs() : branchDiffs())),
    ];
  }
  for (const f of found) console.error(`${f.path}:${f.line}: ${f.rule}`);
  if (found.length) {
    console.error(
      `\n${found.length} line(s) look like real data. Use made-up data instead (see the top of scripts/real-data.mjs).`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) main(process.argv.slice(2));
