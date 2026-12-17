// No real data of any kind in the repo (see scripts/real-data.mjs). The
// examples of real-looking data below are put together at run time, so this
// file's own text passes the check it tests.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../../package.json';
import {
  branchDiffs,
  commitMessage,
  findDenied,
  findRealData,
  guardBase,
  newIssueIds,
  readDenyList,
  stagedDiffs,
  trackedFiles,
} from '../../scripts/real-data.mjs';

const rules = (path: string, line: string, allow?: Parameters<typeof findRealData>[2]) =>
  findRealData(path, line, allow).map((f) => f.rule);
const long = (d: string) => d.repeat(10);
const key = (n: number) => 'M' + `E-${n}`;

describe('the repo', () => {
  it('has no tracked file that looks like real data', () => {
    const found = trackedFiles().flatMap(({ path, text }) => findRealData(path, text));
    expect(found.map((f) => `${f.path}:${f.line}: ${f.rule}`)).toEqual([]);
  });

  it('adds no real issue id since main, comments and Markdown included', () => {
    expect(newIssueIds(...branchDiffs()).map((f) => `${f.path}:${f.line}: ${f.rule}`)).toEqual([]);
  });
});

/** A diff of one file as DIFF makes it, from its hunks' lines. */
const diffOf = (path: string, hunks: Array<[at: number, lines: string[]]>) =>
  [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks.flatMap(([at, lines]) => [`@@ -${at},1 +${at},${lines.length} @@`, ...lines]),
  ].join('\n');
const at = (diff: string | string[]) =>
  newIssueIds(...(Array.isArray(diff) ? diff : [diff])).map((f) => `${f.path}:${f.line}: ${f.rule}`);

describe('newIssueIds', () => {
  it('flags a real issue id an added line brings in, in a comment, a title, Markdown or a branch name', () => {
    expect(at(diffOf('src/a.ts', [[3, ['+const a = 1;', `+// Covers ${key(301)}.`]]]))).toEqual([
      'src/a.ts:4: new-issue-id',
    ]);
    expect(at(diffOf('test/a.test.ts', [[9, [`+  it('keeps it (${key(302)})', () => {`]]]))).toEqual([
      'test/a.test.ts:9: new-issue-id',
    ]);
    expect(at(diffOf('docs/a.md', [[1, [`+See ${key(303)}.`]]]))).toEqual(['docs/a.md:1: new-issue-id']);
    expect(at(diffOf('src/a.ts', [[1, [`+  branch: '${key(304).toLowerCase()}-sample',`]]]))).toEqual([
      'src/a.ts:1: new-issue-id',
    ]);
    expect(at(diffOf('src/a.ts', [[1, [`+  id: \`${'F' + 'L'}-\${n}\`,`]]]))).toEqual([
      'src/a.ts:1: new-issue-id',
    ]);
  });

  it('lets a made-up id through, and a real one a line already had when it’s edited, rewrapped or moved in its file', () => {
    expect(
      at(diffOf('test/a.test.ts', [[1, ["+const issue = { id: 'QQ-12' };", '+// QQ-12, ABC-1']]])),
    ).toEqual([]);
    const rewrapped = diffOf('src/a.ts', [
      [1, [`-// The rule (${key(305)}): one long`, '-// line.']],
      [40, ['+// The rule', `+// (${key(305)}): one line.`]],
    ]);
    expect(at(rewrapped)).toEqual([]);
    // Kept once, added twice: the second is new.
    expect(
      at(diffOf('src/a.ts', [[1, [`-// ${key(305)}`, `+// ${key(305)}`, `+// and ${key(305)}`]]])),
    ).toEqual(['src/a.ts:2: new-issue-id']);
    // A line edited, keeping its id, and a new one with it earlier in the file: the new one is found.
    const editedAndNew = diffOf('src/a.ts', [
      [3, [`+// Also ${key(305)}.`]],
      [50, [`-// See ${key(305)}`, `+// See ${key(305)}.`]],
    ]);
    expect(at(editedAndNew)).toEqual(['src/a.ts:3: new-issue-id']);
    // Moved to another file: new there.
    const moved = [
      diffOf('src/a.ts', [[1, [`-// ${key(306)}`]]]),
      diffOf('src/b.ts', [[1, [`+// ${key(306)}`]]]),
    ];
    expect(at(moved.join('\n'))).toEqual(['src/b.ts:1: new-issue-id']);
  });

  it('reads a removed SQL comment as a removed line, not a header, and skips deleted files and the lock file', () => {
    expect(
      at(diffOf('src/core/db/migrations/1.sql', [[1, [`--- ${key(307)}: kept`, `+-- ${key(307)}: kept.`]]])),
    ).toEqual([]);
    const deleted = [
      `diff --git a/x.md b/x.md`,
      'deleted file mode 100644',
      '--- a/x.md',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      `-${key(308)}`,
    ];
    expect(at(deleted.join('\n'))).toEqual([]);
    expect(at(diffOf('package-lock.json', [[1, [`+"${key(309)}"`]]]))).toEqual([]);
  });
});

describe('the added lines git gives', () => {
  let repo: string;
  const g = (...args: string[]) =>
    execFileSync(
      'git',
      // Not the machine's own git settings: signing or hooks would change what these test.
      [
        '-c',
        'user.name=Pip',
        '-c',
        'user.email=pip@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=',
        ...args,
      ],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    ).trim();
  const commit = (file: string, text: string) => {
    writeFileSync(join(repo, file), text);
    g('add', file);
    g('commit', '-q', '-m', 'Sample');
    return g('rev-parse', 'HEAD');
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'real-data-git-'));
    g('init', '-q', '-b', 'main');
    g('config', 'core.autocrlf', 'false');
    commit('a.ts', `// Kept (${key(310)}).\nconst a = 1;\n`);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('checks what’s staged (the pre-commit hook), keeping an id a line had', () => {
    writeFileSync(join(repo, 'a.ts'), `// Kept, reworded (${key(310)}).\nconst a = 1;\n// ${key(311)}\n`);
    writeFileSync(join(repo, 'b.md'), `Also ${key(312)}.\n`);
    g('add', 'a.ts');
    expect(at(stagedDiffs(repo))).toEqual(['a.ts:3: new-issue-id']);
    g('add', 'b.md');
    expect(at(stagedDiffs(repo))).toEqual(['a.ts:3: new-issue-id', 'b.md:1: new-issue-id']);
  });

  it('while committing a merge, counts only what neither side had', () => {
    commit('c.ts', 'const c = 1;\n');
    g('checkout', '-q', '-b', 'older');
    commit('c.ts', 'const c = 2;\n');
    g('checkout', '-q', 'main');
    commit('c.ts', `const c = 3; // ${key(320)}\n`);
    g('checkout', '-q', 'older');
    expect(() => g('merge', '-q', 'main')).toThrow(); // A conflict: the hook runs on its commit.
    writeFileSync(join(repo, 'c.ts'), `const c = 2; // ${key(320)}\n// ${key(321)}\n`);
    g('add', 'c.ts');
    expect(at(stagedDiffs(repo))).toEqual(['c.ts:2: new-issue-id']);
  });

  it('counts a branch’s lines from its merge base with main, uncommitted ones too; on main, from the last commit’s parent', () => {
    const mainTip = g('rev-parse', 'HEAD');
    g('checkout', '-q', '-b', 'feature');
    commit('b.md', `Notes on ${key(313)}.\n`);
    expect(guardBase(repo)).toBe(mainTip);
    writeFileSync(join(repo, 'a.ts'), `// Kept (${key(310)}).\nconst a = 2; // ${key(314)}\n`);
    writeFileSync(join(repo, 'new file.md'), `Untracked, ${key(315)}.\n`);
    // A nested repo (git lists it as a folder): nothing of this one's to read.
    execFileSync('git', ['init', '-q', join(repo, 'nested')]);
    expect(at(branchDiffs(repo))).toEqual([
      'a.ts:2: new-issue-id',
      'b.md:1: new-issue-id',
      'new file.md:1: new-issue-id',
    ]);
    g('add', 'new file.md');
    expect(at(branchDiffs(repo))).toContain('new file.md:1: new-issue-id');
    g('rm', '-q', '--cached', 'new file.md');
    rmSync(join(repo, 'new file.md'));
    rmSync(join(repo, 'nested'), { recursive: true, force: true });
    g('checkout', '-q', '--', 'a.ts');
    g('checkout', '-q', 'main');
    g('merge', '-q', '--no-ff', '-m', 'Merge', 'feature');
    expect(guardBase(repo)).toBe(mainTip);
    expect(at(branchDiffs(repo))).toEqual(['b.md:1: new-issue-id']);
  });

  it('keeps the ids a branch added before the check, from its cut-over, after main moves on and when merged', () => {
    g('checkout', '-q', '-b', 'feature');
    const from = commit('b.md', `From before the check: ${key(316)}.\n`);
    g('checkout', '-q', 'main');
    commit('c.ts', 'const c = 1;\n');
    g('checkout', '-q', 'feature');
    g('merge', '-q', '--no-edit', 'main');
    commit('d.md', `After it: ${key(317)}.\n`);
    expect(at(branchDiffs(repo, from))).toEqual(['d.md:1: new-issue-id']);
    // Without the cut-over, the kept one counts.
    expect(at(branchDiffs(repo, g('rev-parse', 'main')))).toEqual([
      'b.md:1: new-issue-id',
      'd.md:1: new-issue-id',
    ]);
    g('checkout', '-q', 'main');
    commit('e.ts', 'const e = 1;\n');
    g('merge', '-q', '--no-ff', '-m', 'Merge', 'feature');
    expect(at(branchDiffs(repo, from))).toEqual(['d.md:1: new-issue-id']);
  });

  it('needs main to count from', () => {
    g('branch', '-m', 'main', 'trunk');
    expect(() => guardBase(repo)).toThrow(/fetch-depth: 0/);
  });
});

describe('findRealData', () => {
  it('flags a service id or a copied timestamp, not a made-up number', () => {
    expect(rules('test/a.ts', `harvestId: '${long('4')}'`)).toEqual(['long-number']);
    expect(rules('src/a.ts', `at: ${'1'.repeat(13)},`)).toEqual(['long-number']);
    expect(rules('docs/a.md', `Entry ${long('5')}.`)).toEqual(['long-number']);
    expect(rules('test/a.ts', `'id:\\n${long('5')}'`)).toEqual(['long-number']);
    expect(rules('test/a.ts', 'at: 1_790_000_000_000, id: 1001, size: 0.1234567890, at: 1.7e12')).toEqual([]);
  });

  it('flags an address but not a placeholder', () => {
    expect(rules('README.md', ['write to someone', 'mail.co'].join('@'))).toEqual(['email']);
    for (const ok of ['pip@example.com', 'a@b.x.test', 'noreply@anthropic.com', 'electron@40.0.0'])
      expect(rules('test/a.ts', ok)).toEqual([]);
  });

  it("allows the owner's handle only in the repo's address and authorship", () => {
    expect(rules('src/a.ts', `C:/src/${pkg.author.name}/x`)).toEqual(['owner-handle']);
    expect(rules('README.md', `github.com/${pkg.author.name}/x`)).toEqual([]);
  });

  it('flags a real home folder or short name, not a placeholder or a git ref', () => {
    expect(rules('test/a.ts', ['C:', 'Users', 'Real Name', 'x'].join('\\'))).toEqual(['user-folder']);
    expect(rules('test/a.ts', ['', 'home', 'someone', 'x'].join('/'))).toEqual(['user-folder']);
    expect(rules('test/a.ts', ['c:', 'users', 'someone', 'x'].join('/'))).toEqual(['user-folder']);
    expect(rules('src/a.ts', ['C:', 'REALNA' + '~1', 'x'].join('\\'))).toEqual(['user-folder']);
    expect(rules('src/a.ts', 'REALNA' + '~12')).toEqual(['user-folder']);
    expect(rules('test/a.ts', "'C:/Users/Ada Fern/.bashrc', '/home/pip', 'HEAD~1', /home/pip or")).toEqual(
      [],
    );
  });

  it('flags a real team key used as data, not in a comment or a test title, nor outside data files', () => {
    expect(rules('test/a.test.ts', `const issue = { id: '${key(12)}' };`)).toEqual(['team-key']);
    expect(rules('src/core/db/migrations/1.sql', `INSERT INTO issues VALUES ('${key(3)}');`)).toEqual([
      'team-key',
    ]);
    expect(rules('test/a.test.ts', `// Covers ${key(224)}.`)).toEqual([]);
    expect(rules('test/a.test.ts', `const x = 1; // see ${key(224)}`)).toEqual([]);
    expect(rules('test/a.test.ts', `  it('keeps it (${key(205)})', () => {`)).toEqual([]);
    expect(rules('test/a.test.ts', `  it('x', () => expect(f('${key(1)}')).toBe(1));`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `  it.each(['${key(1)}'])('takes %s', (id) => {`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `  id: \`${'M' + 'E'}-\${n}\`,`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `  url: 'https://x // ${key(4)}',`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `# ${key(4)} in a fixture's Markdown`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `  'issue:\\n\\n${key(9)}: Limited',`)).toEqual(['team-key']);
    expect(rules('test/a.test.ts', `const time${key(9)} = 1;`)).toEqual([]);
    expect(rules('src/core/db/migrations/1.sql', `-- Covers ${key(224)}.`)).toEqual([]);
    expect(rules('src/core/time/a.ts', `'# ${key(153)}: the report'`)).toEqual([]);
    expect(rules('test/a.test.ts', "const issue = { id: 'QQ-12' };")).toEqual([]);
  });

  it('lets an allowed made-up value through, but still checks the rest of its line', () => {
    const allow = [{ path: 'src/a.ts', rule: 'long-number', text: long('7'), why: 'made up' }];
    expect(rules('src/a.ts', long('7'), allow)).toEqual([]);
    expect(rules('src/a.ts', `${long('7')} ${long('9')}`, allow)).toEqual(['long-number']);
    expect(rules('src/other.ts', long('7'), allow)).toEqual(['long-number']);
  });

  it('skips npm’s lock file', () => {
    expect(rules('package-lock.json', ['someone', 'mail.co'].join('@'))).toEqual([]);
  });
});

describe('CI', () => {
  const workflow = (name: string) =>
    readFileSync(join(import.meta.dirname, '../../.github/workflows', name), 'utf8');

  it('checks every change for real data, docs too, with main to count added lines from', () => {
    const check = workflow('real-data.yml');
    expect(check).not.toMatch(/paths/);
    expect(check).toMatch(/fetch-depth: 0/);
    expect(check).toMatch(/run: node scripts\/real-data\.mjs$/m);
    // npm test's check needs main too.
    expect(workflow('ci.yml')).toMatch(/fetch-depth: 0/);
  });
});

describe('commitMessage', () => {
  it('keeps what git keeps: not # lines, nor the diff below the scissors', () => {
    const text = [
      'Claude: Fix it',
      '',
      '# Please enter the commit message',
      '# ------------------------ >8 ------------------------',
      'diff --git a/x b/x',
      '-a removed line',
    ].join('\n');
    expect(commitMessage(text)).toBe('Claude: Fix it\n');
  });
});

describe('the deny-list', () => {
  it('is read from a file outside the repo, skipping blanks and # lines, and matched without case', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'deny-')), 'list.txt');
    writeFileSync(file, '# clients\nAcme Widgets\n\n  Zed Co  \n');
    const deny = readDenyList(file);
    expect(deny).toEqual(['Acme Widgets', 'Zed Co']);
    expect(findDenied('a.md', 'fine\nfor ACME widgets', deny)).toEqual([
      { path: 'a.md', line: 2, rule: 'deny-list entry 1' },
    ]);
  });

  it('is empty when there is no file', () => {
    expect(readDenyList(join(tmpdir(), 'no-such-deny-list.txt'))).toEqual([]);
    expect(readDenyList(null)).toEqual([]);
  });
});
