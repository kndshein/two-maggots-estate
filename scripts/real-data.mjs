// No real data of any kind in the repo: names, issue ids, hours, service ids,
// emails. The repo is public, and git keeps whatever lands in it forever. Tests
// and fixtures use made-up data; a one-off fix that needs real data reads it
// from a file outside the repo (as migration 034 does).
//
// This file can't list the real data it guards against (that would put it in
// the repo), so its rules match shapes only real data has. The test suite runs
// them over every tracked file (test/unit/no-real-data.test.ts, so CI does too).
//
//   node scripts/real-data.mjs              every tracked file, as in the working tree
//   node scripts/real-data.mjs --staged     what's staged, plus the deny-list (the pre-commit hook)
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
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Where a match may start: not inside a word, but right after an escape like \n in a string. */
const START = String.raw`(?:(?<![\w.])|(?<=\\[nrt]))`;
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
    why: "ME and FL are this workspace's real Linear team keys, so an id with either is a real issue. Test data, fixtures and migrations use made-up keys (QQ-1, ABC-1); a comment or a test's title may still name the real issue it's about.",
    find: (line, path) =>
      DATA_PATH.test(path)
        ? (code(withoutTitle(line), path).match(new RegExp(String.raw`${START}(?:ME|FL)-(?:\d|\$\{)`, 'gi'))
            ?.length ?? 0)
        : 0,
  },
];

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

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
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
    found = (staged ? stagedFiles() : trackedFiles()).flatMap(({ path, text }) => [
      ...findRealData(path, text),
      ...(staged ? findDenied(path, text, deny) : []),
    ]);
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
