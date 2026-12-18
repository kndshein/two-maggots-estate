import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentManager, type WorkerHooks } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { slug } from '../../src/core/rooms/worktrees';
import { FAKE_PROMPTS, FAKE_REVIEWER, FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';
import { REAL_WORK_MS } from '../real-work';

// Each git command is a new process, which on Windows costs ~50ms idle and
// several times that while the rest of the suite runs alongside. So repos are
// built once per file and copied for each test, and only the code under test
// runs git.

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Windows may still hold a file a just-ended git process had open. */
const removeDir = (path: string) =>
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

// Undone after each test, last first, so a setup that failed halfway cleans up what it made.
let undo: (() => unknown)[] = [];
afterEach(async () => {
  const steps = undo.reverse();
  undo = [];
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw errors[0];
});

let hasGit = true;
try {
  execFileSync('git', ['--version'], { windowsHide: true });
} catch {
  hasGit = false;
}

describe('slug', () => {
  it('makes branch- and folder-safe names', () => {
    expect(slug('Pip the Builder!')).toBe('pip-the-builder');
    expect(slug('  ')).toBe('agent');
    expect(slug('Zoë/../x')).toBe('zoe-x');
  });
});

const workerHooks = (calls: string[]): WorkerHooks => ({
  session: (agent) => ({
    appTools: [{ name: 'dev_server', description: 'Runs it.', input: {}, run: async () => '' }],
    shellGuard: () => 'Use dev_server.',
    prompt: ` Hello ${agent.name}.`,
  }),
  leftovers: (id, text) => calls.push(`leftovers ${id} ${text}`),
  aroundBranch: async (id, fn) => {
    calls.push(`stop ${id}`);
    try {
      return await fn();
    } finally {
      calls.push(`restart ${id}`);
    }
  },
  releaseWorktree: async (id, path) => {
    calls.push(path ? `release ${id} ${path}` : `release ${id}`);
  },
  roomRemoved: async (id) => {
    calls.push(`room ${id}`);
  },
  ended: (id) => calls.push(`ended ${id}`),
});

describe('worker hooks (dev servers and leftovers)', () => {
  let calls: string[];
  let engine: FakeEngine;
  let manager: AgentManager;
  let roomId: string;

  // No worktrees here, so no git: a room folder with a .git folder is enough.
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-hooks-'));
    undo.push(() => removeDir(dir));
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    const repos = createRepos(openDatabase(':memory:'));
    undo.push(() => repos.db.close());
    const rooms = new RoomRegistry(repos.rooms);
    roomId = rooms.createRepoRoom({ path: join(dir, 'repo'), name: 'Workshop' }).id;
    calls = [];
    engine = new FakeEngine({ mcpTools: true });
    manager = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: { claude: engine },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
    });
    undo.push(() => manager.shutdown());
    manager.setWorkerHooks(workerHooks(calls));
  });

  it('gives a worker its tools, shell guard and prompt line, and passes on what its session left running', async () => {
    const a = await manager.create({ roomId, name: 'Pip' });
    await manager.send(a.id, PROMPTS.hello);
    await until(() => engine.started.length === 1);
    const opts = engine.started[0]!;
    expect(opts.appTools?.map((t) => t.name)).toEqual(['dev_server']);
    expect(opts.shellGuard?.('npm run dev')).toBe('Use dev_server.');
    expect(opts.systemPromptAppend).toContain(' Hello Pip.');
    opts.onLeftovers?.('Stopped PID 9.');
    expect(calls).toContain(`leftovers ${a.id} Stopped PID 9.`);
  });

  it('tells the hooks a room is going once its agents have stopped', async () => {
    await manager.create({ roomId, name: 'Pip' });
    await manager.removeRoom(roomId);
    expect(calls).toEqual([`room ${roomId}`]);
  });

  it('a failed turn stops its background work, and its ending is passed on', async () => {
    const a = await manager.create({ roomId, name: 'Pip' });
    await manager.send(a.id, FAKE_PROMPTS.backgroundThenError);
    await until(() => engine.sessions[0]?.stoppedBackground.length === 1);
    expect(engine.sessions[0]!.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
    await until(() => calls.includes(`ended ${a.id}`));
    expect(manager.backgroundTasks(a.id)).toEqual([]);
  });
});

describe.skipIf(!hasGit)('worktrees', { timeout: REAL_WORK_MS }, () => {
  /** Holds `plain/repo` (one commit on main) and `remote/{repo,origin.git}`. */
  let fixtures: string;
  let dir: string;
  let repo: string;
  let manager: AgentManager;
  let roomId: string;

  beforeAll(() => {
    fixtures = mkdtempSync(join(tmpdir(), 'estate-wt-fixtures-'));
    // Only the person's own git config is left out; the system one holds Git for Windows' core.fscache.
    const globalConfig = join(fixtures, 'gitconfig');
    writeFileSync(globalConfig, '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);

    const plain = join(fixtures, 'plain', 'repo');
    mkdirSync(plain, { recursive: true });
    git(plain, 'init', '-q', '-b', 'main');
    git(plain, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'init');

    // On the remote: two issue branches with a commit, and main two commits on.
    // The repo last fetched main one commit on, before the issue branch was
    // pushed, so a test only sees the newer commits if the code fetches them.
    // Its local main is still at init.
    const remote = join(fixtures, 'remote');
    const local = join(remote, 'repo');
    cpSync(plain, local, { recursive: true });
    git(remote, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    const commitOn = (parent: string, msg: string) =>
      git(local, ...IDENTITY, 'commit-tree', 'HEAD^{tree}', '-p', parent, '-m', msg).trim();
    const issueWork = commitOn('HEAD', 'remote issue work');
    const lastFetched = commitOn('HEAD', 'main as last fetched');
    const mainMoved = commitOn(lastFetched, 'main moved on');
    // By path, not remote name, so the push doesn't update the repo's remote-tracking refs.
    git(
      local,
      'push',
      '-q',
      '../origin.git',
      `${issueWork}:refs/heads/papa/grn-7-remote`,
      `${issueWork}:refs/heads/papa/grn-6-remote`,
      `${mainMoved}:refs/heads/main`,
    );
    // Relative, so it still points at the copy's own origin.git.
    git(local, 'remote', 'add', 'origin', '../origin.git');
    git(local, 'update-ref', 'refs/remotes/origin/main', lastFetched);
    git(local, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    // About ten git runs in a row.
  }, REAL_WORK_MS);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (fixtures) removeDir(fixtures);
  });

  /** A fresh copy of a fixture as a repo room, with a manager that makes worktrees. */
  function useRepo(fixture: 'plain' | 'remote') {
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'estate-wt-'));
      undo.push(() => removeDir(dir));
      cpSync(join(fixtures, fixture), dir, { recursive: true });
      repo = join(dir, 'repo');
      const repos = createRepos(openDatabase(':memory:'));
      undo.push(() => repos.db.close());
      const rooms = new RoomRegistry(repos.rooms);
      roomId = rooms.createRepoRoom({ path: repo, name: 'Workshop' }).id;
      manager = new AgentManager({
        repos,
        rooms,
        hub: new EventHub(),
        engines: { claude: new FakeEngine() },
        loginStatus: () => ({ ok: true, detail: 'ok' }),
        worktreesDir: join(dir, 'worktrees'),
      });
      undo.push(() => manager.shutdown());
    });
  }

  const commit = (cwd: string, msg: string) =>
    git(cwd, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', msg);
  const lastCommit = (cwd: string) => git(cwd, 'log', '-1', '--format=%s').trim();
  const upstream = (cwd: string) => git(cwd, 'rev-parse', '--abbrev-ref', '@{upstream}').trim();

  describe('in a repo room', () => {
    useRepo('plain');

    it('gives each agent in a repo room its own worktree and branch', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const b = await manager.create({ roomId, name: 'Pip!' });
      expect(a.branch).toBe('estate/pip');
      expect(b.branch).toBe('estate/pip-2');
      expect(a.worktreePath).toBe(join(dir, 'worktrees', roomId, 'pip'));
      expect(existsSync(join(a.worktreePath!, '.git'))).toBe(true);
      expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
    });

    it('makes worktrees for two agents created at once whose names make the same branch', async () => {
      const made = await Promise.all([
        manager.create({ roomId, name: 'Pip' }),
        manager.create({ roomId, name: 'Pip!' }),
      ]);
      expect(made.map((a) => a.branch).sort()).toEqual(['estate/pip', 'estate/pip-2']);
      for (const a of made) expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe(a.branch);
    });

    it('refuses a name while an agent with it is still being made', async () => {
      const made = manager.create({ roomId, name: 'Pip' });
      await expect(manager.create({ roomId, name: ' pip ' })).rejects.toThrow(/"pip" is being made/);
      // One the app names itself passes it over too.
      const next = manager.create({ roomId });
      await made;
      await expect(manager.create({ roomId, name: 'PIP' })).rejects.toThrow(/already been called "PIP"/);
      expect((await next).name).toBe('Moss');
      expect(manager.list().map((a) => a.name)).toEqual(['Pip', 'Moss']);
    });

    it("checks for changes without rewriting the worktree's index (a commit there would find it locked)", async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const file = join(a.worktreePath!, 'notes.txt');
      writeFileSync(file, 'hi');
      git(a.worktreePath!, 'add', 'notes.txt');
      commit(a.worktreePath!, 'notes');
      const index = git(a.worktreePath!, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
      const before = readFileSync(index);
      // Same content, new times: a plain status would refresh the index and write it back.
      utimesSync(file, new Date(2001, 0, 1), new Date(2001, 0, 1));
      expect(await manager.uncommitted(a.id)).toEqual([]);
      expect(readFileSync(index).equals(before)).toBe(true);
    });

    it('asks before archiving an agent with uncommitted changes, and keeps its branch', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      writeFileSync(join(a.worktreePath!, 'notes.txt'), 'hi');
      expect(await manager.uncommitted(a.id)).toEqual(['notes.txt']);
      await expect(manager.archive(a.id)).rejects.toThrow(/uncommitted changes in 1 file/);
      expect(existsSync(a.worktreePath!)).toBe(true);
      await manager.archive(a.id, { discardChanges: true });
      expect(existsSync(a.worktreePath!)).toBe(false);
      expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
    });

    it('removes a clean worktree on archive', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await manager.archive(a.id);
      expect(existsSync(a.worktreePath!)).toBe(false);
      // Nor the room's folder, which held only it.
      expect(existsSync(dirname(a.worktreePath!))).toBe(false);
      expect(existsSync(join(dir, 'worktrees'))).toBe(true);
    });

    describe('with worker hooks', () => {
      let calls: string[];

      beforeEach(() => {
        calls = [];
        manager.setWorkerHooks(workerHooks(calls));
      });

      it('stops the dev server around a branch switch, and starts it again even if the switch fails', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        await manager.useBranch(a.id, 'papa/grn-1-x');
        expect(calls).toEqual([`stop ${a.id}`, `restart ${a.id}`]);
        writeFileSync(join(a.worktreePath!, 'wip.txt'), 'x');
        calls.length = 0;
        await expect(manager.useBranch(a.id, 'papa/grn-2-y')).rejects.toThrow(/uncommitted/);
        expect(calls).toEqual([`stop ${a.id}`, `restart ${a.id}`]);
      });

      it('releases the worktree before removing it on archive', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        await manager.archive(a.id);
        expect(calls).toEqual([`release ${a.id}`]);
        expect(existsSync(a.worktreePath!)).toBe(false);
      });
    });
  });

  describe('in a workspace room with attached repos', () => {
    let engine: FakeEngine;
    let rooms: RoomRegistry;
    let repos: ReturnType<typeof createRepos>;
    let ws: string;
    let app: string;
    let api: string;

    beforeEach(() => {
      // Full path: rooms store folders that way (no Windows short names).
      dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-wt-')));
      undo.push(() => removeDir(dir));
      ws = join(dir, 'ws');
      app = join(ws, 'app');
      // A space, as the terminal's command line has to quote.
      api = join(ws, 'my api');
      cpSync(join(fixtures, 'plain', 'repo'), app, { recursive: true });
      cpSync(join(fixtures, 'plain', 'repo'), api, { recursive: true });
      repos = createRepos(openDatabase(':memory:'));
      undo.push(() => repos.db.close());
      rooms = new RoomRegistry(repos.rooms);
      roomId = rooms.createWorkspaceRoom({ path: ws, name: 'Hall', repos: [app, api] }).id;
      engine = new FakeEngine();
      manager = new AgentManager({
        repos,
        rooms,
        hub: new EventHub(),
        engines: { claude: engine },
        loginStatus: () => ({ ok: true, detail: 'ok' }),
        worktreesDir: join(dir, 'worktrees'),
      });
      undo.push(() => manager.shutdown());
    });

    const wt = (agent: string, folder: string) => join(dir, 'worktrees', roomId, agent, folder);
    const notes = (agentId: string) =>
      repos.messages.list(agentId).flatMap((m) => (m.body.type === 'note' ? [m.body.text] : []));
    /** Starts its session (where worktrees are brought up to date) and waits for the turn to end. */
    async function startSession(agentId: string) {
      const before = engine.started.length;
      const turns = () => repos.messages.list(agentId).filter((m) => m.body.type === 'turn_end').length;
      const ended = turns();
      await manager.send(agentId, PROMPTS.hello);
      await until(
        () => engine.started.length > before && turns() > ended && !manager.isBusy(agentId),
        REAL_WORK_MS,
      );
      return engine.started.at(-1)!;
    }

    it('gives a workspace agent its own worktree of each attached repo when its session starts, and tells it about them', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      expect(a.worktreePath).toBeNull();
      expect(a.repoWorktrees).toEqual([]);
      const opts = await startSession(a.id);
      expect(opts.cwd).toBe(ws);
      expect(opts.addDirs).toEqual([wt('pip', 'app'), wt('pip', 'my-api')]);
      expect(manager.get(a.id)?.repoWorktrees).toEqual([
        { repo: app, path: wt('pip', 'app') },
        { repo: api, path: wt('pip', 'my-api') },
      ]);
      expect(git(wt('pip', 'my-api'), 'branch', '--show-current').trim()).toBe('estate/pip');
      expect(opts.systemPromptAppend).toContain(
        `- ${wt('pip', 'app')}: your worktree of ${app}, on the branch "estate/pip"`,
      );
      expect(opts.systemPromptAppend).toContain(
        "switch to the issue's branch in each of these worktrees you change",
      );
      // The next session reuses them.
      await manager.stop(a.id);
      expect((await startSession(a.id)).addDirs).toEqual([wt('pip', 'app'), wt('pip', 'my-api')]);
    });

    it('numbers a branch the repo already has (another room’s agent’s), and a folder another agent with the same name has', async () => {
      // As a repo room's agent called Pip would have it.
      git(app, 'branch', 'estate/pip');
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      expect(git(wt('pip', 'app'), 'branch', '--show-current').trim()).toBe('estate/pip-2');
      expect(git(wt('pip', 'my-api'), 'branch', '--show-current').trim()).toBe('estate/pip');
      const b = await manager.create({ roomId, name: 'Pip!' });
      expect((await startSession(b.id)).addDirs).toEqual([wt('pip', 'app-2'), wt('pip', 'my-api-2')]);
      expect(git(wt('pip', 'app-2'), 'branch', '--show-current').trim()).toBe('estate/pip-3');
    });

    it('hands the terminal the worktrees too', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const entered = await manager.enterTerminal(a.id);
      expect(entered).toMatchObject({ cwd: ws, addDirs: [wt('pip', 'app'), wt('pip', 'my-api')] });
      manager.leaveTerminal(a.id);
    });

    it('removes a clean worktree of a repo detached since, and keeps one with changes, saying so', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const b = await manager.create({ roomId, name: 'Moss' });
      await startSession(a.id);
      await startSession(b.id);
      writeFileSync(join(wt('moss', 'my-api'), 'wip.txt'), 'x');
      rooms.update(roomId, { repos: [app] });
      await manager.stop(a.id);
      await manager.stop(b.id);
      expect((await startSession(a.id)).addDirs).toEqual([wt('pip', 'app')]);
      expect(existsSync(wt('pip', 'my-api'))).toBe(false);
      expect(manager.get(a.id)?.repoWorktrees.map((w) => w.repo)).toEqual([app]);
      // The branch stays, as with an archived agent's.
      expect(git(api, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
      expect(notes(a.id)).toEqual([]);

      const opts = await startSession(b.id);
      expect(opts.addDirs).toEqual([wt('moss', 'app'), wt('moss', 'my-api')]);
      // Told it's kept for its changes, not as a repo to switch to an issue's branch.
      const [attached, kept] = opts.systemPromptAppend!.split('no longer attached to the room');
      expect(attached).toContain(wt('moss', 'app'));
      expect(attached).not.toContain(wt('moss', 'my-api'));
      expect(kept).toContain(`- ${wt('moss', 'my-api')}: your worktree of ${api}`);
      expect(notes(b.id)).toEqual([
        `${api} is no longer attached to Hall, but Moss's worktree of it at ${wt('moss', 'my-api')} has uncommitted changes, so it stays until it's archived, or the changes are committed or discarded.`,
      ]);
      // Under the repo's folder name, not the worktree's.
      expect(await manager.uncommitted(b.id)).toEqual(['my api/wip.txt']);
    });

    it('releases what runs from a detached worktree before removing it, and keeps one with ignored files, saying so once', async () => {
      const calls: string[] = [];
      manager.setWorkerHooks(workerHooks(calls));
      const a = await manager.create({ roomId, name: 'Pip' });
      const b = await manager.create({ roomId, name: 'Moss' });
      await startSession(a.id);
      await startSession(b.id);
      // Ignored by all the repo's worktrees, as a .gitignore would without being a change itself.
      writeFileSync(join(api, '.git', 'info', 'exclude'), 'node_modules/\n');
      mkdirSync(join(wt('moss', 'my-api'), 'node_modules'));
      writeFileSync(join(wt('moss', 'my-api'), 'node_modules', 'x.js'), 'x');
      rooms.update(roomId, { repos: [app] });
      await manager.stop(a.id);
      await manager.stop(b.id);
      await startSession(a.id);
      expect(calls).toContain(`release ${a.id} ${wt('pip', 'my-api')}`);
      expect(existsSync(wt('pip', 'my-api'))).toBe(false);

      await startSession(b.id);
      expect(existsSync(join(wt('moss', 'my-api'), 'node_modules', 'x.js'))).toBe(true);
      const kept = `${api} is no longer attached to Hall, but Moss's worktree of it at ${wt('moss', 'my-api')} has files git ignores (like node_modules/), which removing it would delete, so it stays until it's archived.`;
      expect(notes(b.id)).toEqual([kept]);
      // Still so at the next start: not said again.
      await manager.stop(b.id);
      await startSession(b.id);
      expect(notes(b.id)).toEqual([kept]);
    });

    it('makes again a worktree deleted outside the app', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      removeDir(wt('pip', 'app'));
      await manager.stop(a.id);
      expect((await startSession(a.id)).addDirs?.slice().sort()).toEqual([
        wt('pip', 'app'),
        wt('pip', 'my-api'),
      ]);
      expect(git(wt('pip', 'app'), 'branch', '--show-current').trim()).toBe('estate/pip-2');
    });

    it("drops only that worktree's record, not those of the person's own worktrees out of reach", async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      // The person's, on a drive that isn't plugged in, say.
      const theirs = join(dir, 'usb', 'app-hotfix');
      git(app, 'worktree', 'add', '-b', 'hotfix', theirs);
      removeDir(theirs);
      removeDir(wt('pip', 'app'));
      await manager.stop(a.id);
      await startSession(a.id);
      const listed = git(app, 'worktree', 'list', '--porcelain');
      expect(listed).toContain('app-hotfix');
      expect(listed).toContain(join('pip', 'app').replaceAll('\\', '/'));
    });

    it('works without an attached repo whose folder is gone, saying so', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      removeDir(api);
      expect((await startSession(a.id)).addDirs).toEqual([wt('pip', 'app')]);
      const gone = `${api} is attached to Hall but isn't a git repo there any more, so Pip works without it.`;
      expect(notes(a.id)).toEqual([gone]);
      // Said once while it holds, and again once it holds again.
      await manager.stop(a.id);
      await startSession(a.id);
      expect(notes(a.id)).toEqual([gone]);
      cpSync(join(fixtures, 'plain', 'repo'), api, { recursive: true });
      await manager.stop(a.id);
      await startSession(a.id);
      removeDir(api);
      await manager.stop(a.id);
      await startSession(a.id);
      expect(notes(a.id)).toEqual([gone, gone]);
      // Archiving it doesn't trip over the repo that's gone.
      await manager.archive(a.id);
      expect(existsSync(wt('pip', 'app'))).toBe(false);
    });

    it('archives an agent whose attached repo was deleted after its worktree was made', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      removeDir(api);
      expect(await manager.uncommitted(a.id)).toEqual([]);
      await manager.archive(a.id);
      expect(existsSync(wt('pip', 'app'))).toBe(false);
      expect(repos.agents.get(a.id)?.archivedAt).toBeTruthy();
    });

    it("takes back the worktrees it made if one can't be made, and starts no session", async () => {
      const broken = join(ws, 'broken');
      mkdirSync(broken);
      // Passes as a repo (it has .git), but git can't open it.
      writeFileSync(join(broken, '.git'), 'gitdir: nowhere');
      rooms.update(roomId, { repos: [app, broken] });
      const a = await manager.create({ roomId, name: 'Pip' });
      await expect(manager.enterTerminal(a.id)).rejects.toThrow(
        /Couldn't make a worktree of .*broken for Pip/,
      );
      expect(existsSync(wt('pip', 'app'))).toBe(false);
      expect(existsSync(join(dir, 'worktrees', roomId))).toBe(false);
      expect(existsSync(join(dir, 'worktrees'))).toBe(true);
      expect(git(app, 'branch', '--list', 'estate/pip').trim()).toBe('');
      expect(manager.get(a.id)?.repoWorktrees).toEqual([]);
      expect(manager.isInTerminal(a.id)).toBe(false);
    });

    it("says a worktree deleted outside the app was made again only if it's kept", async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      removeDir(wt('pip', 'app'));
      const broken = join(ws, 'broken');
      mkdirSync(broken);
      writeFileSync(join(broken, '.git'), 'gitdir: nowhere');
      rooms.update(roomId, { repos: [app, api, broken] });
      await manager.stop(a.id);
      await expect(manager.enterTerminal(a.id)).rejects.toThrow(/Couldn't make a worktree of .*broken/);
      expect(existsSync(wt('pip', 'app'))).toBe(false);
      expect(notes(a.id).filter((t) => t.includes('was gone'))).toEqual([]);
      rooms.update(roomId, { repos: [app, api] });
      await startSession(a.id);
      expect(notes(a.id).filter((t) => t.includes('was gone'))).toHaveLength(1);
    });

    it("keeps, and records, a worktree it made that it couldn't take back", async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const add = repos.agents.addRepoWorktrees.bind(repos.agents);
      let failed = false;
      vi.spyOn(repos.agents, 'addRepoWorktrees').mockImplementation((id, list, forget) => {
        if (failed) return add(id, list, forget);
        failed = true;
        // Locked, git won't remove them even with --force, as with a file held open on Windows.
        for (const w of list) git(w.repo, 'worktree', 'lock', w.path);
        throw new Error('disk full');
      });
      await expect(manager.enterTerminal(a.id)).rejects.toThrow('disk full');
      expect(manager.get(a.id)?.repoWorktrees).toEqual([
        { repo: app, path: wt('pip', 'app') },
        { repo: api, path: wt('pip', 'my-api') },
      ]);
      // One remade for a worktree deleted outside the app replaces its record.
      git(api, 'worktree', 'unlock', wt('pip', 'my-api'));
      git(app, 'worktree', 'unlock', wt('pip', 'app'));
      removeDir(wt('pip', 'app'));
      failed = false;
      await expect(manager.enterTerminal(a.id)).rejects.toThrow('disk full');
      expect(manager.get(a.id)?.repoWorktrees).toEqual([
        { repo: app, path: wt('pip', 'app') },
        { repo: api, path: wt('pip', 'my-api') },
      ]);
      expect(existsSync(wt('pip', 'app'))).toBe(true);
      expect(notes(a.id).at(-1)).toContain("couldn't be taken back after that failed, so it's kept");
      expect(git(app, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
      expect(notes(a.id)).toContain(
        `Pip's new worktree of ${app} at ${wt('pip', 'app')} couldn't be taken back after that failed, so it's kept as its worktree of that repo.`,
      );
      git(app, 'worktree', 'unlock', wt('pip', 'app'));
      await manager.archive(a.id);
      expect(existsSync(wt('pip', 'app'))).toBe(false);
    });

    it('makes no worktrees for an agent being archived', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      let entering: Promise<unknown> | undefined;
      manager.setWorkerHooks({
        ...workerHooks([]),
        // Work handed to it while it's being archived.
        releaseWorktree: async () => {
          entering = manager.enterTerminal(a.id).catch((err: Error) => err.message);
          await entering;
        },
      });
      await manager.archive(a.id);
      expect(await entering).toBe("Pip's worktrees are being removed.");
      expect(existsSync(wt('pip', 'app'))).toBe(false);
    });

    it('asks before archiving an agent with changes in any of its worktrees, then removes them all', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      writeFileSync(join(wt('pip', 'app'), 'wip.txt'), 'x');
      await expect(manager.archive(a.id)).rejects.toThrow(/uncommitted changes in 1 file/);
      const b = await manager.create({ roomId, name: 'Moss' });
      await startSession(b.id);
      await manager.archive(a.id, { discardChanges: true });
      expect(existsSync(wt('pip', 'app'))).toBe(false);
      expect(existsSync(wt('pip', 'my-api'))).toBe(false);
      // Its folder goes too, but not the room's, which still holds Moss's.
      expect(existsSync(dirname(wt('pip', 'app')))).toBe(false);
      expect(existsSync(wt('moss', 'app'))).toBe(true);
      expect(repos.agents.get(a.id)?.repoWorktrees).toEqual([]);
    });

    it('removes the clean worktrees with the room, and keeps one with changes', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      writeFileSync(join(wt('pip', 'app'), 'wip.txt'), 'x');
      await manager.removeRoom(roomId);
      expect(existsSync(join(wt('pip', 'app'), 'wip.txt'))).toBe(true);
      expect(existsSync(wt('pip', 'my-api'))).toBe(false);
    });

    it('keeps every worktree, and the room, when the database can’t let the room go', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      await startSession(a.id);
      vi.spyOn(rooms, 'remove').mockImplementationOnce(() => {
        throw new Error('FOREIGN KEY constraint failed');
      });
      await expect(manager.removeRoom(roomId)).rejects.toThrow(/FOREIGN KEY/);
      expect(existsSync(wt('pip', 'app'))).toBe(true);
      expect(existsSync(wt('pip', 'my-api'))).toBe(true);
      expect(repos.agents.get(a.id)?.repoWorktrees).toHaveLength(2);
      // Tried again once the cause is gone, it goes as it would have.
      await manager.removeRoom(roomId);
      expect(existsSync(wt('pip', 'app'))).toBe(false);
      expect(rooms.get(roomId)).toBeUndefined();
    });

    it('names a file in a worktree of an attached repo with the repo, and one in the person’s checkout as such, in a permission prompt', async () => {
      const a = await manager.create({ roomId, name: 'Pip' });
      const opts = await startSession(a.id);
      const ask = (requestId: string, file_path: string) =>
        void opts.onPermission({ requestId, tool: 'Edit', input: { file_path }, agentId: a.id });
      ask('r1', join(wt('pip', 'my-api'), 'src', 'x.ts'));
      ask('r2', join(ws, 'notes.md'));
      ask('r3', join(dir, 'elsewhere.txt'));
      ask('r4', join(api, 'src', 'x.ts'));
      expect(manager.permissionContext('r1')?.file).toMatchObject({
        relative: join('src', 'x.ts'),
        worktreeOf: 'my api',
      });
      expect(manager.permissionContext('r2')?.file).toMatchObject({ relative: 'notes.md' });
      expect(manager.permissionContext('r2')?.file).not.toHaveProperty('worktreeOf');
      expect(manager.permissionContext('r3')?.file).toEqual({
        path: join(dir, 'elsewhere.txt'),
        relative: null,
        exists: false,
      });
      // The person's own checkout: told apart from the agent's worktree of it.
      expect(manager.permissionContext('r4')?.file).toMatchObject({
        relative: join('my api', 'src', 'x.ts'),
        checkoutOf: 'my api',
      });
    });
  });

  describe("switching to a Linear issue's branch", () => {
    describe('in a repo with no remote', () => {
      useRepo('plain');

      it('creates the branch, drops the unused estate branch, and records it', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        const after = await manager.useBranch(a.id, 'papa/grn-42-build-header');
        expect(after.agent.branch).toBe('papa/grn-42-build-header');
        // No remote, so nothing it lacks from one.
        expect(after.note).toBeUndefined();
        expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('papa/grn-42-build-header');
        // estate/pip had nothing of its own, so it's gone.
        expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toBe('');
      });

      it('keeps the estate branch if it has commits of its own', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        commit(a.worktreePath!, 'work on the estate branch');
        git(repo, 'branch', 'papa/grn-1-x', 'main');
        await manager.useBranch(a.id, 'papa/grn-1-x');
        expect(git(repo, 'branch', '--list', 'estate/pip').trim()).toContain('estate/pip');
      });

      it("starts a new issue branch from main, not from the worktree's other issue", async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        await manager.useBranch(a.id, 'papa/grn-1-first');
        commit(a.worktreePath!, 'unmerged work on GRN-1');
        await manager.useBranch(a.id, 'papa/grn-2-second');
        expect(git(a.worktreePath!, 'log', '--format=%s')).not.toContain('unmerged work on GRN-1');
      });

      it('refuses with uncommitted changes, or a branch another agent is on', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        const b = await manager.create({ roomId, name: 'Moss' });
        writeFileSync(join(a.worktreePath!, 'wip.txt'), 'x');
        await expect(manager.useBranch(a.id, 'papa/grn-9')).rejects.toThrow(
          /uncommitted changes \(wip.txt\)/,
        );
        expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
        await manager.useBranch(b.id, 'papa/grn-9');
        rmSync(join(a.worktreePath!, 'wip.txt'));
        await expect(manager.useBranch(a.id, 'papa/grn-9')).rejects.toThrow(
          /Moss already works on papa\/grn-9/,
        );
      });

      it('gives a branch to only one of two agents switched to it at once', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        const b = await manager.create({ roomId, name: 'Moss' });
        const [first, second] = await Promise.allSettled([
          manager.useBranch(a.id, 'papa/grn-5'),
          manager.useBranch(b.id, 'papa/grn-5'),
        ]);
        expect(first.status).toBe('fulfilled');
        expect(second).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringMatching(/Pip already works on papa\/grn-5/),
          }),
        });
        expect(manager.get(b.id)?.branch).toBe('estate/moss');
      });

      it('refuses a second switch for an agent already switching', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        const [first, second] = await Promise.allSettled([
          manager.useBranch(a.id, 'papa/grn-5'),
          manager.useBranch(a.id, 'papa/grn-6'),
        ]);
        expect(first.status).toBe('fulfilled');
        expect(second).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringMatching(/Pip is already switching branches/),
          }),
        });
        expect(manager.get(a.id)?.branch).toBe('papa/grn-5');
        expect(git(repo, 'branch', '--list', 'papa/grn-6').trim()).toBe('');
      });
    });

    describe('in a repo with a remote', () => {
      useRepo('remote');

      const configLock = () => join(repo, '.git', 'config.lock');
      /** A commit (with no parent) for a ref to point at. */
      const at = (msg: string) => git(repo, ...IDENTITY, 'commit-tree', 'HEAD^{tree}', '-m', msg).trim();

      it("uses the remote's branch when it is there, tracking it", async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        await manager.useBranch(a.id, 'papa/grn-7-remote');
        expect(lastCommit(a.worktreePath!)).toBe('remote issue work');
        expect(upstream(a.worktreePath!)).toBe('origin/papa/grn-7-remote');
      });

      it("starts a new branch from the remote's default branch otherwise", async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        await manager.useBranch(a.id, 'papa/grn-8-new');
        expect(lastCommit(a.worktreePath!)).toBe('main moved on');
        // Not tracking main: its own upstream comes with its first push.
        expect(() => upstream(a.worktreePath!)).toThrow();
      });

      it("starts a branch the repo has no copy of anywhere from the remote's default branch as last fetched, when the remote can't be reached", async () => {
        // The remote has papa/grn-7-remote, but this repo never fetched it.
        removeDir(join(dir, 'origin.git'));
        const a = await manager.create({ roomId, name: 'Pip' });
        const { note } = await manager.useBranch(a.id, 'papa/grn-7-remote');
        expect(lastCommit(a.worktreePath!)).toBe('main as last fetched');
        expect(() => upstream(a.worktreePath!)).toThrow();
        expect(note).toMatch(
          /^The remote couldn't be reached \(.+\), so papa\/grn-7-remote is a new branch from origin\/main as last fetched; the remote may already have one with work on it\.$/,
        );
      });

      describe("using the repo's own copy of the branch when the remote can't be reached", () => {
        const fetchIssueBranch = () =>
          git(
            repo,
            'fetch',
            '-q',
            'origin',
            'refs/heads/papa/grn-7-remote:refs/remotes/origin/papa/grn-7-remote',
          );
        const tip = (ref: string) => git(repo, 'rev-parse', ref).trim();

        it('makes it from the remote-tracking ref an earlier fetch left, tracking it', async () => {
          fetchIssueBranch();
          removeDir(join(dir, 'origin.git'));
          const a = await manager.create({ roomId, name: 'Pip' });
          const { note } = await manager.useBranch(a.id, 'papa/grn-7-remote');
          expect(lastCommit(a.worktreePath!)).toBe('remote issue work');
          expect(upstream(a.worktreePath!)).toBe('origin/papa/grn-7-remote');
          expect(note).toMatch(
            /^The remote couldn't be reached \(.+\), so papa\/grn-7-remote is the remote's copy as last fetched, and may be behind it\.$/,
          );
        });

        it("switches to a local branch as it is, with no copy of the remote's to track", async () => {
          removeDir(join(dir, 'origin.git'));
          git(repo, 'branch', 'papa/grn-9-local', at('local work'));
          const a = await manager.create({ roomId, name: 'Pip' });
          const { note } = await manager.useBranch(a.id, 'papa/grn-9-local');
          expect(lastCommit(a.worktreePath!)).toBe('local work');
          expect(() => upstream(a.worktreePath!)).toThrow();
          expect(note).toBeUndefined();
        });

        it("keeps a local branch that has diverged from the remote's, and tracks the remote's if it tracked nothing", async () => {
          fetchIssueBranch();
          removeDir(join(dir, 'origin.git'));
          git(repo, 'branch', 'papa/grn-7-remote', at('local work'));
          const before = tip('refs/heads/papa/grn-7-remote');
          const a = await manager.create({ roomId, name: 'Pip' });
          await manager.useBranch(a.id, 'papa/grn-7-remote');
          expect(tip('refs/heads/papa/grn-7-remote')).toBe(before);
          expect(lastCommit(a.worktreePath!)).toBe('local work');
          expect(upstream(a.worktreePath!)).toBe('origin/papa/grn-7-remote');
        });

        it('leaves the upstream a local branch already has', async () => {
          fetchIssueBranch();
          removeDir(join(dir, 'origin.git'));
          git(repo, 'branch', 'papa/grn-7-remote', at('local work'));
          git(repo, 'branch', '--set-upstream-to=origin/main', 'papa/grn-7-remote');
          const a = await manager.create({ roomId, name: 'Pip' });
          await manager.useBranch(a.id, 'papa/grn-7-remote');
          expect(upstream(a.worktreePath!)).toBe('origin/main');
        });

        it("fails, keeping a local branch and its commits, if its upstream can't be set (the config stays locked)", async () => {
          fetchIssueBranch();
          git(repo, 'branch', 'papa/grn-7-remote', at('local work'));
          const before = tip('refs/heads/papa/grn-7-remote');
          const a = await manager.create({ roomId, name: 'Pip' });
          writeFileSync(configLock(), '');
          await expect(manager.useBranch(a.id, 'papa/grn-7-remote')).rejects.toThrow(
            /Couldn't switch to papa\/grn-7-remote: .*could not lock config file/,
          );
          rmSync(configLock());
          expect(tip('refs/heads/papa/grn-7-remote')).toBe(before);
          expect(git(repo, 'log', '-1', '--format=%s', 'papa/grn-7-remote').trim()).toBe('local work');
          expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
          // It waits out every retry, as in the test for a branch the switch made itself.
        });
      });

      it("starts a new branch, rather than bring back a copy left from a fetch, when the remote says it doesn't have it", async () => {
        git(repo, 'update-ref', 'refs/remotes/origin/papa/grn-8-new', at('since deleted on the remote'));
        const a = await manager.create({ roomId, name: 'Pip' });
        const { note } = await manager.useBranch(a.id, 'papa/grn-8-new');
        expect(lastCommit(a.worktreePath!)).toBe('main moved on');
        expect(() => upstream(a.worktreePath!)).toThrow();
        expect(note).toBeUndefined();
      });

      it('tracks the right branch for each of two agents switched at once', async () => {
        const [a, b] = await Promise.all([
          manager.create({ roomId, name: 'Pip' }),
          manager.create({ roomId, name: 'Moss' }),
        ]);
        await Promise.all([
          manager.useBranch(a.id, 'papa/grn-7-remote'),
          manager.useBranch(b.id, 'papa/grn-6-remote'),
        ]);
        expect(upstream(a.worktreePath!)).toBe('origin/papa/grn-7-remote');
        expect(upstream(b.worktreePath!)).toBe('origin/papa/grn-6-remote');
      });

      it('sets the upstream once another git lets go of the config', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        writeFileSync(configLock(), '');
        const switching = manager.useBranch(a.id, 'papa/grn-7-remote');
        // The branch is made before its upstream is set: the config is let go of just after.
        await until(
          () => existsSync(join(repo, '.git', 'refs', 'heads', 'papa', 'grn-7-remote')),
          REAL_WORK_MS,
        );
        await new Promise((r) => setTimeout(r, 200));
        rmSync(configLock());
        await switching;
        expect(lastCommit(a.worktreePath!)).toBe('remote issue work');
        expect(upstream(a.worktreePath!)).toBe('origin/papa/grn-7-remote');
      });

      it('drops the branch it made, rather than leave it untracked, if the config stays locked', async () => {
        const a = await manager.create({ roomId, name: 'Pip' });
        writeFileSync(configLock(), '');
        await expect(manager.useBranch(a.id, 'papa/grn-7-remote')).rejects.toThrow(
          /Couldn't switch to papa\/grn-7-remote: .*could not lock config file/,
        );
        rmSync(configLock());
        expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
        // So a second try makes it again, tracked, rather than switching to it as it is.
        expect(git(repo, 'branch', '--list', 'papa/grn-7-remote').trim()).toBe('');
        // It waits out every retry (1.5 s of pauses between git runs), on top of the usual git.
      });

      describe("finding the remote's default branch when the remote can't be reached", () => {
        beforeEach(() => removeDir(join(dir, 'origin.git')));

        it('passes over an origin/HEAD whose branch is gone', async () => {
          git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
          const a = await manager.create({ roomId, name: 'Pip' });
          await manager.useBranch(a.id, 'papa/grn-8-new');
          expect(lastCommit(a.worktreePath!)).toBe('main as last fetched');
        });

        it('follows origin/HEAD to a default branch with another name', async () => {
          git(repo, 'update-ref', 'refs/remotes/origin/trunk', at('trunk tip'));
          git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
          const a = await manager.create({ roomId, name: 'Pip' });
          await manager.useBranch(a.id, 'papa/grn-8-new');
          expect(lastCommit(a.worktreePath!)).toBe('trunk tip');
        });

        it("doesn't take a branch under main (main/sub) for main", async () => {
          git(repo, 'update-ref', '-d', '--no-deref', 'refs/remotes/origin/HEAD');
          git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
          git(repo, 'update-ref', 'refs/remotes/origin/main/sub', at('main/sub tip'));
          git(repo, 'update-ref', 'refs/remotes/origin/master', at('master tip'));
          const a = await manager.create({ roomId, name: 'Pip' });
          await manager.useBranch(a.id, 'papa/grn-8-new');
          expect(lastCommit(a.worktreePath!)).toBe('master tip');
        });
      });

      it("refuses, rather than making a new branch, when the remote has it but it can't be fetched", async () => {
        // A ref lock left by another git process makes the fetch fail.
        const lockDir = join(repo, '.git', 'refs', 'remotes', 'origin', 'papa');
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(join(lockDir, 'grn-7-remote.lock'), '');
        const a = await manager.create({ roomId, name: 'Pip' });
        await expect(manager.useBranch(a.id, 'papa/grn-7-remote')).rejects.toThrow(
          /Couldn't switch to papa\/grn-7-remote/,
        );
        expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
        expect(git(repo, 'branch', '--list', 'papa/grn-7-remote').trim()).toBe('');
      });

      it("refuses, rather than use an older copy left from a fetch, when the remote has it but it can't be fetched", async () => {
        git(repo, 'update-ref', 'refs/remotes/origin/papa/grn-7-remote', at('older remote work'));
        // update-ref leaves it a loose ref, so its lock file goes beside it.
        writeFileSync(join(repo, '.git', 'refs', 'remotes', 'origin', 'papa', 'grn-7-remote.lock'), '');
        const a = await manager.create({ roomId, name: 'Pip' });
        await expect(manager.useBranch(a.id, 'papa/grn-7-remote')).rejects.toThrow(
          /Couldn't switch to papa\/grn-7-remote/,
        );
        expect(git(a.worktreePath!, 'branch', '--show-current').trim()).toBe('estate/pip');
        expect(git(repo, 'branch', '--list', 'papa/grn-7-remote').trim()).toBe('');
      });
    });
  });
});
