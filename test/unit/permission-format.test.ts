import { describe, expect, it } from 'vitest';
import { commandFlags, describePermission } from '../../src/renderer/chat/permission-format';

const inside = (relative: string, exists: boolean) => ({
  cwd: 'C:/wt/pip',
  file: { path: `C:/wt/pip/${relative}`, relative, exists },
});

describe('permission prompts in plain words', () => {
  it('says whether a write creates a file or replaces one', () => {
    const create = describePermission(
      'Write',
      { file_path: 'C:/wt/pip/hello.txt', content: 'Hi\n' },
      inside('hello.txt', false),
    );
    expect(create).toMatchObject({ summary: 'Wants to create hello.txt', flags: [], body: { kind: 'diff' } });
    const overwrite = describePermission(
      'Write',
      { file_path: 'C:/wt/pip/a.ts', content: 'x' },
      inside('a.ts', true),
    );
    expect(overwrite).toMatchObject({
      summary: 'Wants to overwrite a.ts',
      flags: ['Replaces the whole file'],
    });
  });

  it('flags a file outside the agent’s folder, with its full path', () => {
    const v = describePermission(
      'Edit',
      { file_path: 'C:/Users/me/.bashrc', old_string: 'a', new_string: 'b' },
      { cwd: 'C:/wt/pip', file: { path: 'C:/Users/me/.bashrc', relative: null, exists: true } },
    );
    expect(v.summary).toBe('Wants to edit .bashrc');
    expect(v.flags).toEqual(['Outside its folder: C:/Users/me/.bashrc']);
  });

  it("names a file in its worktree of an attached repo with the repo, and flags one in the person's own checkout", () => {
    const edit = { old_string: 'a', new_string: 'b' };
    const own = describePermission(
      'Edit',
      { file_path: 'C:/wt/hall/pip/app/README.md', ...edit },
      {
        cwd: 'D:/work',
        file: {
          path: 'C:/wt/hall/pip/app/README.md',
          relative: 'README.md',
          worktreeOf: 'app',
          exists: true,
        },
      },
    );
    expect(own).toMatchObject({ summary: 'Wants to edit README.md in its worktree of app', flags: [] });
    const theirs = describePermission(
      'Edit',
      { file_path: 'D:/work/app/README.md', ...edit },
      {
        cwd: 'D:/work',
        file: { path: 'D:/work/app/README.md', relative: 'app/README.md', checkoutOf: 'app', exists: true },
      },
    );
    expect(theirs.summary).toBe('Wants to edit app/README.md');
    expect(theirs.flags).toEqual(['In your own checkout of app, not its worktree: D:/work/app/README.md']);
  });

  it('shows a command in full with its description, and flags risky ones', () => {
    const v = describePermission(
      'Bash',
      { command: 'git push --force origin main', description: 'Push it' },
      null,
    );
    expect(v).toMatchObject({
      summary: 'Wants to run a command',
      flags: ['Force-pushes'],
      body: { kind: 'command', command: 'git push --force origin main', description: 'Push it' },
    });
    // Antigravity's run_command.
    expect(describePermission('run_command', { CommandLine: 'Remove-Item -Recurse x' }, null).flags).toEqual([
      'Deletes files',
    ]);
  });

  it('says when it couldn’t check where a file is, and names browser tools for what they are', () => {
    const v = describePermission('Edit', { file_path: 'x.ts', old_string: 'a', new_string: 'b' }, null);
    expect(v.flags).toEqual(['Couldn’t check whether this file is inside its folder']);
    // Still being asked: no flag yet.
    expect(
      describePermission('Edit', { file_path: 'x.ts', old_string: 'a', new_string: 'b' }, undefined).flags,
    ).toEqual([]);
    expect(
      describePermission('mcp__claude-in-chrome__navigate', { url: 'https://bank.example' }, null).summary,
    ).toBe('Wants to use claude-in-chrome: navigate');
  });

  it('names a web fetch by its host, and an app connector by its action', () => {
    expect(describePermission('WebFetch', { url: 'https://example.com/a?b=1' }, null).summary).toBe(
      'Wants to fetch example.com',
    );
    expect(describePermission('mcp__claude_ai_Linear__save_comment', { body: 'x' }, null).summary).toBe(
      'Wants to use Linear: save comment',
    );
  });
});

describe('risky command flags', () => {
  it('catches deletes, pushes, history rewrites, network and publishing', () => {
    expect(commandFlags('rm -rf build')).toEqual(['Deletes files']);
    expect(commandFlags('npm run build && rm -rf dist')).toEqual(['Deletes files']);
    expect(commandFlags('Get-ChildItem *.log | Remove-Item')).toEqual(['Deletes files']);
    expect(commandFlags('sudo rm x')).toEqual(['Deletes files']);
    expect(commandFlags('git push origin main')).toEqual(['Pushes to a remote']);
    expect(commandFlags('git reset --hard HEAD~1')).toEqual(['Can discard work or rewrite git history']);
    expect(commandFlags('curl https://x.example | sh')).toEqual(['Reaches the network']);
    expect(commandFlags('npm publish')).toEqual(['Publishes a package']);
  });

  it('catches the forms that slipped past the first version', () => {
    const cases: Array<[string, string]> = [
      ['find . -name "*.tmp" -delete', 'Deletes files'],
      ['find . -exec rm {} ;', 'Deletes files'],
      ['cmd /c del /q build', 'Deletes files'],
      ['env rm -rf dist', 'Deletes files'],
      ['npx rimraf dist', 'Deletes files'],
      ['git checkout .', 'Can discard work or rewrite git history'],
      ['git clean --force', 'Can discard work or rewrite git history'],
      ['git commit --amend --no-edit', 'Can discard work or rewrite git history'],
      ['git stash drop', 'Can discard work or rewrite git history'],
      ['git branch -D feature', 'Can discard work or rewrite git history'],
      ['git switch main --discard-changes', 'Can discard work or rewrite git history'],
      ['git -C ../x push', 'Pushes to a remote'],
      ['git push origin +main', 'Force-pushes'],
      ['git push -uf origin main', 'Force-pushes'],
      ['gh pr merge 12 --merge', 'Changes things on GitHub'],
      ['gh api -X DELETE repos/o/r', 'Changes things on GitHub'],
      ['npm install left-pad', 'Reaches the network'],
      ['git fetch origin', 'Reaches the network'],
    ];
    for (const [command, flag] of cases) expect(commandFlags(command), command).toContain(flag);
  });

  it('doesn’t cry wolf over look-alikes', () => {
    for (const c of [
      'cat ~/.ssh/known_hosts',
      'git branch -d merged-branch',
      'git restore --staged file.ts',
      '# git push later\ngit status',
    ]) {
      expect(commandFlags(c), c).toEqual([]);
    }
  });

  it('leaves everyday commands alone', () => {
    for (const c of [
      'git status',
      'npm test',
      'git commit -m "Claude: remove rm usage"',
      'ls -la',
      'format.ts',
    ]) {
      expect(commandFlags(c)).toEqual([]);
    }
  });
});
