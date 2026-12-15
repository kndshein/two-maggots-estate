import { describe, expect, it } from 'vitest';
import { agyBrainDir, readOnlyAnswer, refusedCommand } from '../../../src/core/engines/antigravity/read-only';

const brain = agyBrainDir('C:\\Users\\pip\\AppData\\Roaming\\Two Maggots Estate\\antigravity\\gemini');
const scratch = `${brain}\\0b5e-conversation\\scratch`;

describe('Antigravity’s read-only rule', () => {
  it.each([
    ['git log --oneline -20'],
    ['git -C C:\\rooms\\garden status'],
    ['git fetch origin'],
    ['git diff origin/main...HEAD'],
    ['type README.md'],
    ['npm ls'],
    ['git show HEAD:push.md'],
    ['cat pushgh.txt'],
    ['node -e "console.log(1)"'],
  ])('lets `%s` run', (command) => {
    expect(refusedCommand(command)).toBeUndefined();
    expect(
      readOnlyAnswer({ tool: 'run_command', kind: 'execute', input: { CommandLine: command } }, brain),
    ).toEqual({
      behavior: 'allow',
    });
  });

  it.each([
    ['gh pr create --fill', /`gh`/],
    ['gh.exe api repos/acme/garden', /`gh`/],
    ['cd C:\\rooms\\garden && gh issue close 4', /`gh`/],
    ['"C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 3', /`gh`/],
    ['powershell -c "gh pr list"', /`gh`/],
    ['git push', /`git push`/],
    ['git push origin HEAD:main', /`git push`/],
    ['git -C C:\\rooms\\garden push --force', /`git push`/],
    ['git -c core.sshCommand="ssh -v" push', /`git push`/],
    ['git -c "user.name=Pip Green" --git-dir="C:\\a b\\.git" push', /`git push`/],
    // Refused though harmless: the rule leans to refusing.
    ['git log --grep gh', /`gh`/],
    ['git --no-pager push origin', /`git push`/],
    ['GIT.EXE push', /`git push`/],
    ['git status; git push', /`git push`/],
    ['git push;', /`git push`/],
    ['git push&&echo ok', /`git push`/],
    ['(git push)', /`git push`/],
    ['cmd /c "git push"', /`git push`/],
    ['gi^t push', /`git push`/],
    ['git --git-dir .git push', /`git push`/],
    ['git --work-tree . push', /`git push`/],
    ['git --config-env a=b push', /`git push`/],
    ['git send-pack origin main', /`git push`/],
    ['"C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git-send-pack.exe" origin main', /`git push`/],
    ['git-push origin', /`git push`/],
    ['git-remote-https origin https://example.com/r.git', /`git push`/],
    ['git -C x subtree push --prefix=docs origin pages', /`git push`/],
    ['git -c alias.p=push p', /`git push`/],
    ['gh>o api', /`gh`/],
    ['gh<x', /`gh`/],
    ['gh.cmd pr list', /`gh`/],
    ["& 'gh' pr list", /`gh`/],
    ['', /couldn’t read its command/],
    ['  ', /couldn’t read its command/],
  ])('refuses `%s`', (command, why) => {
    expect(refusedCommand(command)).toMatch(why);
    const answer = readOnlyAnswer(
      { tool: 'run_command', kind: 'execute', input: { CommandLine: command } },
      brain,
    );
    expect(answer).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/^Refused run_command: .*only read\.$/),
    });
  });

  it('reads long commands quickly', () => {
    const started = Date.now();
    for (const command of [
      'git ' + '--x '.repeat(5000) + 'log',
      'git ' + '-c '.repeat(5000) + 'log',
      'git -c ' + 'a"b'.repeat(3000),
      'git -c "'.repeat(130_000),
    ]) {
      expect(refusedCommand(command)).toBeUndefined();
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a command it can’t find in agy’s ask', () => {
    expect(
      readOnlyAnswer({ tool: 'run_command', kind: 'execute', input: { Cmd: 'gh pr list' } }, brain),
    ).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/couldn’t read its command/),
    });
  });

  it('lets agy write its own scratch files, and nothing else', () => {
    const write = (Path: string) =>
      readOnlyAnswer({ tool: 'write_file', kind: 'edit', input: { Path, Content: 'x' } }, brain);
    expect(write(`${scratch}\\notes.md`)).toEqual({ behavior: 'allow' });
    expect(write('C:\\rooms\\garden\\README.md')).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/changes C:\\rooms\\garden\\README\.md, outside agy's own scratch/),
    });
    expect(write(`${brain}\\..\\settings.json`)).toMatchObject({ behavior: 'deny' });
    expect(write(brain)).toMatchObject({ behavior: 'deny' });
    expect(write('scratch\\notes.md')).toMatchObject({ behavior: 'deny' });
    expect(
      readOnlyAnswer(
        { tool: 'edit_file', input: { Path: 'C:\\rooms\\garden\\a.ts', Target: 'a', Replacement: 'b' } },
        brain,
      ),
    ).toMatchObject({ behavior: 'deny' });
    expect(readOnlyAnswer({ tool: 'edit_file', input: { TargetFile: `${scratch}\\a.ts` } }, brain)).toEqual({
      behavior: 'allow',
    });
    expect(readOnlyAnswer({ tool: 'remove', kind: 'delete', input: {} }, brain)).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/changes a file/),
    });
  });

  it('refuses every write when it doesn’t know agy’s scratch folder', () => {
    expect(
      readOnlyAnswer({
        tool: 'write_file',
        kind: 'edit',
        input: { Path: `${scratch}\\notes.md`, Content: 'x' },
      }),
    ).toMatchObject({ behavior: 'deny' });
  });

  it('lets reads and agy’s own bookkeeping through', () => {
    for (const tool of [
      'read_file',
      'search_web',
      'list_dir',
      'manage_task',
      'update_steps',
      'invoke_subagent',
    ]) {
      expect(readOnlyAnswer({ tool, input: {} }, brain)).toEqual({ behavior: 'allow' });
    }
    expect(readOnlyAnswer({ tool: 'something_new', kind: 'fetch', input: {} }, brain)).toEqual({
      behavior: 'allow',
    });
  });

  it('refuses tools it doesn’t know, and leaving its mode', () => {
    expect(readOnlyAnswer({ tool: 'browser_click', kind: 'other', input: {} }, brain)).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/doesn’t know this tool/),
    });
    expect(readOnlyAnswer({ tool: 'exit_plan_mode', kind: 'switch_mode', input: {} }, brain)).toMatchObject({
      behavior: 'deny',
    });
  });
});
