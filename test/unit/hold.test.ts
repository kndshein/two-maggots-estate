// Whose data folder it is, and what can't happen on a copy of one (ME-166).
// Each copy here has work that would run, and a process that would be stopped,
// if it were taken for the app's own; `on its own folder` shows that it would.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { createRepos, openDatabase, openToRead, type Repos } from '../../src/core/db';
import {
  systemProcesses,
  windowsProcess,
  type ProcessInfo,
  type ProcessScanner,
} from '../../src/core/util/processes';
import { createApp, type App } from '../../src/main/app';
import { OPENED_KEY } from '../../src/core/db/backup';
import {
  chooseFolder,
  DEV_DIR_NAME,
  readMark,
  SAMPLE_DIR_NAME,
  sameFolder,
  writeMark,
  type FolderFacts,
} from '../../src/main/data-folder';
import { DB_FILE } from '../../src/main/legacy-data';
import { fillSample } from '../../src/main/sample-data';
import { schemas, type Channel, type IpcResult } from '../../src/shared/ipc';
import { FakeEngine } from '../fakes/fake-engine';
import { fakeNameModel } from '../fakes/fake-names';
import { REAL_WORK_MS } from '../real-work';

const main = vi.hoisted(() => ({
  invoke: undefined as unknown as (event: null, channel: string, input: unknown) => Promise<unknown>,
  relaunch: vi.fn(),
  quit: vi.fn(),
  restartToUpdate: vi.fn(),
  update: 'off',
}));
vi.mock('electron', () => ({
  app: { relaunch: main.relaunch, quit: main.quit },
  BrowserWindow: {
    getAllWindows: () => [{ minimize() {}, maximize() {}, isMaximized: () => false, close() {} }],
  },
  dialog: {},
  shell: {},
  ipcMain: { handle: (_channel: string, f: typeof main.invoke) => (main.invoke = f) },
}));
vi.mock('../../src/main/notifier', () => ({ setBadge: vi.fn() }));
vi.mock('../../src/main/updates', () => ({
  updateStatus: () => ({ current: '1.0.0', state: main.update }),
  checkForUpdate: vi.fn(),
  restartToUpdate: main.restartToUpdate,
}));
vi.mock('../../src/main/open-room', () => ({
  editorsFound: () => [],
  openInEditor: vi.fn(),
  openInExplorer: vi.fn(),
}));
const { registerIpc } = await import('../../src/main/ipc');

const windows = process.platform === 'win32';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Each test opens the app on real data, and some start, scan for and end real processes.
describe('a data folder', { timeout: REAL_WORK_MS }, () => {
  let top: string;
  /** Stands in for the installed app's usual folder. Never the real one. */
  let usual: string;
  let apps: App[];
  let engine: FakeEngine;
  /** A harmless process the data lists as an agent's dev server. Stopping one is real: it's as the system tells it. */
  let standIn: ChildProcess | undefined;
  let info: ProcessInfo | undefined;
  let processes: ProcessScanner;
  let scans: () => number;

  const exited = () => !standIn || standIn.exitCode !== null || standIn.signalCode !== null;

  /**
   * Before oldData(), for the tests that mind it. The others list a process that has gone.
   * It names a file in the usual folder, as a dev server names its worktree, so crash cleanup knows it.
   */
  async function startStandIn(): Promise<void> {
    standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', join(usual, 'server.js')], {
      stdio: 'ignore',
    });
    const pid = standIn.pid!;
    const found = windows
      ? await windowsProcess(pid)
      : (await systemProcesses.list()).find((p) => p.pid === pid);
    if (!found) throw new Error('The stand-in process isn’t there.');
    info = found;
  }

  function withData<T>(folder: string, use: (repos: Repos) => T): T {
    const repos = createRepos(openDatabase(join(folder, DB_FILE)));
    try {
      return use(repos);
    } finally {
      repos.db.close();
    }
  }

  /** Every row of every table. */
  const everything = (repos: Repos) =>
    Object.fromEntries(
      (
        repos.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map(({ name }) => [name, repos.db.prepare(`SELECT * FROM "${name}"`).all()]),
    );

  /** Data as 0.24.0 left it after a crash: in use, unmarked, with sessions, work and a dev server under way. */
  function oldData(folder: string): void {
    fillSample(folder);
    withData(folder, (repos) => {
      repos.db.prepare("DELETE FROM settings WHERE key = 'data.folder'").run();
      repos.db.prepare("UPDATE agents SET session_id = 'session-' || name, status = 'working'").run();
      const [agent] = repos.agents.list().filter((a) => a.roomId);
      repos.devServers.put({
        agentId: agent!.id,
        name: 'dev',
        roomId: agent!.roomId!,
        pid: info?.pid ?? 999_999,
        port: 4321,
        cwd: usual,
        startedAt: info?.startedAt ?? Date.now(),
        executable: info?.executable ?? null,
        commandLine: info?.commandLine ?? null,
      });
      // Stopped at a usage limit that has reset since: it carries on at the next start.
      const basil = repos.agents.list().find((a) => a.name === 'Basil')!;
      const paused = repos.delegations.create({
        leadAgentId: repos.agents.list().find((a) => a.role === 'lead')!.id,
        workerAgentId: basil.id,
        goalId: 'goal',
        task: 'Label the jam jars.',
      });
      repos.delegations.finish(paused.id, 'paused', null, Date.now() - 1000);
      expect(readMark(repos)).toBeNull();
      expect(repos.workQueue.list().length).toBeGreaterThan(0);
    });
  }

  const open = (folder: string, facts: Partial<FolderFacts> = {}) => {
    const app = createApp({
      dataDir: folder,
      folder: { installed: true, usual, ...facts },
      engines: { claude: engine },
      processes,
      askModel: fakeNameModel().ask,
    });
    apps.push(app);
    return app;
  };
  const close = async (app: App) => {
    apps.splice(apps.indexOf(app), 1);
    await app.close();
  };
  const ask = (app: App, channel: Channel, input: unknown = {}) => {
    registerIpc(app);
    return main.invoke(null, channel, input) as Promise<IpcResult<unknown>>;
  };

  beforeEach(() => {
    standIn = info = undefined;
    top = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-hold-')));
    usual = join(top, 'Usual Data Folder');
    apps = [];
    engine = new FakeEngine();
    const seen = { scans: 0 };
    scans = () => seen.scans;
    processes = {
      list: async () => {
        seen.scans++;
        return exited() || !info ? [] : [info];
      },
      portOwners: async () => [],
      listening: async () => [],
    };
    main.update = 'off';
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const app of [...apps]) await close(app);
    standIn?.kill();
    rmSync(top, { recursive: true, force: true, maxRetries: 5 });
  });

  describe('on its own folder', () => {
    /** The same folder, written another way. */
    const ways: Array<[string, () => string | null]> = [
      ['as it is', () => usual],
      ['with a trailing slash', () => usual + sep],
      ['in other letter case', () => (windows ? usual.toUpperCase() : null)],
      ['with forward slashes', () => usual.replaceAll('\\', '/')],
      [
        'by its short name',
        () => {
          if (!windows) return null;
          const short = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${usual}") do @echo %~sI"`], {
            encoding: 'utf8',
            windowsVerbatimArguments: true,
          }).stdout.trim();
          // Short names can be turned off for a drive.
          return basename(short).includes('~') ? short : null;
        },
      ],
      [
        'through a link',
        () => {
          const link = join(top, 'link');
          symlinkSync(usual, link, 'junction');
          return link;
        },
      ],
    ];

    it.for(ways)('opens live after an update from before marks, %s', async ([, written], { skip }) => {
      oldData(usual);
      const before = withData(usual, everything);
      const way = written();
      if (way === null) return skip();
      // Either side may be the one written differently.
      for (const [folder, facts] of [
        [way, { usual }],
        [usual, { usual: way }],
      ] as const) {
        const app = open(folder, facts);
        expect(app.hold).toBeNull();
        expect(app.live).not.toBeNull();
        expect(app.dataDir).toBe(usual);
        expect(readMark(app.repos)).toEqual({ folder: usual });
        // Live, it marks when (backUp): a backup from before then misses what changes now.
        expect(app.repos.settings.get(OPENED_KEY)).toBeGreaterThanOrEqual(Date.now() - 60_000);
        await close(app);
        withData(usual, (repos) =>
          repos.db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run('data.folder', OPENED_KEY),
        );
      }
      const after = withData(usual, everything);
      for (const table of ['rooms', 'work_queue', 'issues', 'agent_repo_worktrees', 'settings', 'token_use'])
        expect(after[table], table).toEqual(before[table]);
      // Starting adds to chats (what it stopped, say) and never takes from them.
      expect(after.messages).toEqual(expect.arrayContaining(before.messages!));
      const sessions = (rows: unknown[]) =>
        (rows as { id: string; session_id: string }[]).map((r) => [r.id, r.session_id]);
      expect(sessions(after.agents!)).toEqual(sessions(before.agents!));
    });

    it('carries on what was under way, and stops the dev server a crash left', async () => {
      await startStandIn();
      oldData(usual);
      const app = open(usual);
      await app.live!.carryOn();
      if (!exited()) await once(standIn!, 'exit');
      await vi.waitFor(() => expect(engine.started.length).toBeGreaterThan(0), REAL_WORK_MS);
    });

    it('opens live again once marked, and when a backup is put back in the same place', async () => {
      oldData(usual);
      await close(open(usual));
      const backup = join(top, 'backup');
      cpSync(usual, backup, { recursive: true });
      rmSync(usual, { recursive: true });
      cpSync(backup, usual, { recursive: true });
      expect(open(usual).hold).toBeNull();
    });

    it('marks a new folder, anywhere', async () => {
      const fresh = join(top, 'fresh');
      const app = open(fresh, { installed: false });
      expect(app.hold).toBeNull();
      expect(readMark(app.repos)).toEqual({ folder: fresh });
      await close(app);
      expect(open(fresh, { installed: false }).hold).toBeNull();
    });
  });

  describe('that is a copy', () => {
    let copy: string;

    /** A copy of the usual folder, marked or from before marks. */
    async function copied(marked: boolean): Promise<void> {
      await startStandIn();
      oldData(usual);
      if (marked) withData(usual, (repos) => writeMark(repos, { folder: usual }));
      copy = join(top, 'copy');
      cpSync(usual, copy, { recursive: true });
    }

    it.each([
      ['marked', true, true],
      ['marked', true, false],
      ['from before marks', false, true],
      ['from before marks', false, false],
    ])('%s (%s), installed %s: nothing starts, stops or changes', async (_what, marked, installed) => {
      await copied(marked);
      const before = withData(copy, everything);
      const app = open(copy, { installed });
      expect(app.hold).toEqual({ why: 'copy', canUse: installed, from: marked ? usual : null });
      expect(app.live).toBeNull();
      // Longer than the live one takes to stop the process and start a session.
      await pause(300);
      expect(scans()).toBe(0);
      expect(exited()).toBe(false);
      expect(engine.started).toEqual([]);
      await expect(app.agents.send(app.agents.lead()!.id, 'Hello')).rejects.toThrow();
      await close(app);
      expect(engine.started).toEqual([]);
      expect(withData(copy, everything)).toEqual(before);
    });

    it('is what a folder that was moved or renamed counts as', async () => {
      oldData(usual);
      await close(open(usual));
      const moved = join(top, 'moved');
      renameSync(usual, moved);
      expect(open(moved).hold).toEqual({ why: 'copy', canUse: true, from: usual });
    });

    it('answers every request from the window, or says it’s on hold', async () => {
      await copied(true);
      // Time away all counted and logged: the live app answers it, and here it's only left out.
      withData(copy, ({ issueTime }) => {
        const [start, end] = [Date.now() - 9 * 3_600_000, Date.now() - 8 * 3_600_000];
        issueTime.upsertIssue({
          id: 'SAMPLE-99',
          title: 'Oil the gate',
          url: 'https://example.com/SAMPLE-99',
        });
        issueTime.addAway(start, end);
        issueTime.addAwayTime('SAMPLE-99', [[start, end]]);
        issueTime.complete('SAMPLE-99', end, []);
      });
      const app = open(copy);
      const before = everything(app.repos);
      const room = app.repos.rooms.list()[0]!.id;
      const fern = app.repos.agents.list().find((a) => a.name === 'Fern')!.id;
      const id = fern;
      const issueId = 'SAMPLE-1';
      // Every channel, so a new one is tried here too.
      const inputs: { [C in Channel]: z.input<(typeof schemas)[C]> } = {
        'hold.status': {},
        'hold.use': {},
        'rooms.list': {},
        'rooms.create': { kind: 'workspace', path: top },
        'rooms.update': { id: room, name: 'Other' },
        'rooms.remove': { id: room },
        'rooms.open': { id: room, where: 'explorer' },
        'rooms.load': {},
        'rooms.messages': {},
        'rooms.planIssue': { roomId: room, issueId, title: 'Gate' },
        'linear.status': {},
        'linear.signIn': {},
        'linear.signOut': {},
        'linear.sources': {},
        'linear.roomIssues': { roomId: room },
        'linear.prs': { roomId: room },
        'linear.search': { query: 'ZZ-41' },
        'queue.start': { id: app.repos.workQueue.list()[0]!.id },
        'queue.drop': { id: app.repos.workQueue.list()[0]!.id },
        'queue.move': { id: app.repos.workQueue.list()[0]!.id, by: 1 },
        'issues.release': { issueId },
        'agents.list': {},
        'agents.create': { roomId: room, name: 'Sage' },
        'agents.messages': { id },
        'agents.send': { id, text: 'Hello' },
        'agents.queued': { id },
        'agents.issue': { id },
        'agents.unqueue': { id, queuedId: 'q' },
        'agents.interrupt': { id },
        'agents.releaseTasks': { id },
        'agents.resumeTask': { id },
        'agents.stop': { id },
        'agents.stopBackground': { id },
        'agents.longRunning': {},
        'agents.resume': { id },
        'agents.freshSession': { id },
        'agents.archive': { id },
        'agents.uncommitted': { id },
        'agents.setPermissionMode': { id, mode: 'default' },
        'devServers.list': {},
        'devServers.start': { agentId: id },
        'devServers.stop': { agentId: id, name: 'dev' },
        'devServers.logs': { agentId: id, name: 'dev' },
        'devServers.open': { agentId: id, name: 'dev' },
        'devServers.setup': { roomId: room },
        'threads.list': {},
        'threads.history': { id: app.repos.threads.list()[0]!.id },
        'threads.reply': { id: 'thread', text: 'Yes' },
        'threads.move': { messageId: 'm', from: 'thread', to: 'other' },
        'threads.waiting': {},
        'threads.links': { ids: ['m'] },
        'asks.answer': { id: 'ask', answer: 'Yes' },
        'asks.dismiss': { id: 'ask' },
        'majordomo.dismissError': { messageId: 'm' },
        'ui.viewing': { agentId: id, panel: null, roomId: null, focused: true },
        'ui.activity': {},
        'ui.setBadge': { count: 0, image: null },
        'terminal.open': { agentId: id, cols: 80, rows: 24 },
        'terminal.write': { id, data: 'x' },
        'terminal.resize': { id, cols: 80, rows: 24 },
        'terminal.close': { id },
        'terminal.list': {},
        'permissions.respond': { requestId: 'r', decision: { behavior: 'allow' } },
        'permissions.answer': { requestId: 'r', answers: ['Yes'] },
        'permissions.context': { requestId: 'r' },
        'engines.loginStatus': { refresh: true },
        'time.list': {},
        'time.history': {},
        'tokens.report': {},
        'time.adjust': { issueId, minutes: 5 },
        'time.done': { issueId },
        'time.uat': {},
        'time.uatStart': { issueId },
        'time.uatStop': {},
        'time.issues': {},
        'time.away': {},
        'time.awayOffer': { awayId: 'a', issueId },
        'time.countAway': { awayId: 'a', issueId },
        'time.uncountAway': { awayId: 'a', issueId },
        'time.dismissAway': { awayId: 'a' },
        'time.keepUat': { awayId: 'a' },
        'time.deskAway': { awayId: 'a' },
        'time.undeskAway': { awayId: 'a' },
        'time.own': {},
        'time.place': { messageId: 'm', to: { issueId } },
        'settings.list': {},
        'settings.set': { key: 'appearance.dark', value: true },
        'system.pickFolder': {},
        'updates.status': {},
        'updates.check': {},
        'updates.restart': {},
        'system.editors': {},
        'window.minimize': {},
        'window.maximize': {},
        'window.close': {},
      };
      const blocked: string[] = [];
      const answered: string[] = [];
      const broke: string[] = [];
      for (const channel of Object.keys(schemas) as Channel[]) {
        if (channel === 'hold.use') continue; // The way out, below.
        const res = await ask(app, channel, inputs[channel]);
        if (res.ok) answered.push(channel);
        else if (res.error.includes('on hold')) blocked.push(channel);
        else broke.push(`${channel}: ${res.error}`);
      }
      // Nothing it lets through fails on the read-only database.
      expect(broke).toEqual([]);
      expect(blocked).toEqual(
        expect.arrayContaining([
          'agents.send',
          'queue.start',
          'terminal.open',
          'devServers.stop',
          'settings.set',
        ]),
      );
      expect(answered).toEqual(
        expect.arrayContaining(['agents.messages', 'threads.waiting', 'updates.check']),
      );
      const listed = await ask(app, 'agents.list');
      expect(listed.ok && (listed.value as { status: string }[]).every((a) => a.status === 'idle')).toBe(
        true,
      );
      expect(everything(app.repos)).toEqual(before);
      expect(engine.started).toEqual([]);
      expect(exited()).toBe(false);
    });

    it('runs for real once the person says so, without stopping the original’s dev servers', async () => {
      await copied(true);
      const app = open(copy);
      expect(await ask(app, 'hold.use')).toMatchObject({ ok: true });
      expect(main.relaunch).toHaveBeenCalledOnce();
      expect(main.quit).toHaveBeenCalledOnce();
      expect(() => app.repos.settings.set('x', 1)).toThrow(/readonly/);
      await close(app);

      const again = open(copy);
      expect(again.hold).toBeNull();
      await again.live!.carryOn();
      await vi.waitFor(() => expect(engine.started.length).toBeGreaterThan(0), REAL_WORK_MS);
      expect(exited()).toBe(false);
      await close(again);
      // The original is still the app's own too.
      expect(open(usual).hold).toBeNull();
    });

    it('restarts into an update that’s waiting', async () => {
      await copied(true);
      main.update = 'ready';
      expect(await ask(open(copy), 'hold.use')).toMatchObject({ ok: true });
      expect(main.restartToUpdate).toHaveBeenCalledOnce();
      expect(main.relaunch).not.toHaveBeenCalled();
    });

    it('can’t be made real in a dev build', async () => {
      await copied(true);
      const app = open(copy, { installed: false });
      expect(await ask(app, 'hold.use')).toMatchObject({ ok: false });
      expect(readMark(app.repos)).toEqual({ folder: usual });
      expect(main.relaunch).not.toHaveBeenCalled();
    });
  });

  it('that’s the app’s own has nothing to make real', async () => {
    oldData(usual);
    const app = open(usual);
    expect(await ask(app, 'hold.status')).toEqual({ ok: true, value: null });
    expect(await ask(app, 'hold.use')).toMatchObject({ ok: false });
    expect(main.relaunch).not.toHaveBeenCalled();
  });

  describe('of sample data', () => {
    it('opens on hold, and can’t be made real, even in the installed app', async () => {
      fillSample(join(top, 'sample'));
      const app = open(join(top, 'sample'));
      expect(app.hold).toEqual({ why: 'sample', canUse: false, from: null });
      expect(app.needsYou.count()).toBeGreaterThan(0);
      expect(await ask(app, 'hold.use')).toMatchObject({ ok: false });
    });

    it('is filled afresh each time', () => {
      const dir = join(top, 'sample');
      fillSample(dir);
      const ids = withData(dir, (repos) => repos.rooms.list().map((r) => r.id));
      fillSample(dir);
      const again = withData(dir, (repos) => repos.rooms.list().map((r) => r.id));
      expect(again).toHaveLength(ids.length);
      expect(again).not.toEqual(ids);
    });

    it.each([
      ['marked', true],
      ['from before marks', false],
    ])('never replaces other data (%s)', (_what, marked) => {
      oldData(usual);
      if (marked) withData(usual, (repos) => writeMark(repos, { folder: usual }));
      // As an older version left it: refusing it doesn't bring it up to date either.
      withData(usual, (repos) =>
        repos.db
          .prepare('DELETE FROM schema_migrations WHERE name = (SELECT max(name) FROM schema_migrations)')
          .run(),
      );
      const look = () => {
        const db = openToRead(join(usual, DB_FILE));
        try {
          return everything(createRepos(db));
        } finally {
          db.close();
        }
      };
      const before = look();
      expect(() => fillSample(usual)).toThrow(/isn't sample data/);
      expect(look()).toEqual(before);
    });
  });

  describe('for a run of the app', () => {
    const choose = (installed: boolean, env: { ESTATE_USER_DATA?: string; ESTATE_SAMPLE?: string } = {}) =>
      chooseFolder({ installed, usual, appData: top, env });

    it('is the usual one for the installed app, or the one asked for', () => {
      expect(choose(true)).toEqual({ folder: usual, sample: false, legacy: true });
      const other = join(top, 'other');
      expect(choose(true, { ESTATE_USER_DATA: other })).toEqual({
        folder: other,
        sample: false,
        legacy: false,
      });
      // Sample data is for dev builds.
      expect(choose(true, { ESTATE_SAMPLE: '1' })).toEqual({ folder: usual, sample: false, legacy: true });
    });

    it('is a dev build’s own', () => {
      expect(choose(false)).toEqual({ folder: join(top, DEV_DIR_NAME), sample: false, legacy: false });
      expect(choose(false, { ESTATE_SAMPLE: '1' })).toEqual({
        folder: join(top, SAMPLE_DIR_NAME),
        sample: true,
        legacy: false,
      });
    });

    it('is never the installed app’s for a dev build, however it’s written', () => {
      mkdirSync(usual);
      const link = join(top, 'link');
      symlinkSync(usual, link, 'junction');
      const ways = [usual, usual + sep, join(usual, '..', basename(usual)), link];
      if (windows) ways.push(usual.toUpperCase());
      for (const way of ways) {
        expect(choose(false, { ESTATE_USER_DATA: way }), way).toHaveProperty('refused');
        expect(choose(false, { ESTATE_USER_DATA: way, ESTATE_SAMPLE: '1' }), way).toHaveProperty('refused');
      }
      rmSync(link);
      rmSync(usual, { recursive: true });
      // Nor before the installed app has ever run.
      expect(choose(false, { ESTATE_USER_DATA: usual })).toHaveProperty('refused');
      expect(existsSync(usual)).toBe(false);
    });
  });

  it('is told apart from another folder', () => {
    const [a, b] = [join(top, 'a'), join(top, 'b')];
    mkdirSync(a);
    mkdirSync(b);
    expect(sameFolder(a, b)).toBe(false);
    expect(sameFolder(a, join(top, 'gone'))).toBe(false);
    expect(sameFolder(a, join(a, 'worktrees'))).toBe(false);
  });
});
