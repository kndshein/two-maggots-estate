// No real data of any kind in the repo (see scripts/real-data.mjs). The
// examples of real-looking data below are put together at run time, so this
// file's own text passes the check it tests.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import pkg from '../../package.json';
import {
  commitMessage,
  findDenied,
  findRealData,
  readDenyList,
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
