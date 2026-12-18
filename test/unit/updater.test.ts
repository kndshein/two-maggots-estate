import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROGRESS_MS,
  UPDATE_CHECK_MS,
  Updater,
  compareVersions,
  newestRelease,
  type UpdaterDeps,
} from '../../src/main/updater';
import type { DevServerInfo } from '../../src/shared/dev-servers';
import type { UpdateStatus } from '../../src/shared/ipc';
import type { Agent } from '../../src/shared/models';

const APP = 'two_maggots_estate';
const LATEST = 'https://github.com/o/r/releases/latest/download';
const releases = (...lines: string[]) => '\uFEFF' + lines.join('\r\n');
const entry = (version: string, size = 1000) => `ABC123 ${APP}-${version}-full.nupkg ${size}`;

describe('newestRelease', () => {
  it("reads GitHub's RELEASES file, byte-order mark and all", () => {
    expect(newestRelease(releases(entry('0.15.0', 150_000_000)), APP)).toEqual({
      version: '0.15.0',
      file: `${APP}-0.15.0-full.nupkg`,
      size: 150_000_000,
    });
  });

  it('picks the newest full package, skipping deltas, other apps and junk', () => {
    const text = releases(
      entry('0.9.0'),
      entry('0.10.0'),
      `DEF ${APP}-0.11.0-delta.nupkg 10`,
      `DEF other_app-9.0.0-full.nupkg 10`,
      `DEF two_maggots_estateX-9.0.0-full.nupkg 10`,
      'garbage',
      '',
    );
    expect(newestRelease(text, APP)?.version).toBe('0.10.0');
    expect(newestRelease('', APP)).toBeUndefined();
  });
});

describe('compareVersions', () => {
  it('orders by number, not text, and puts a prerelease before its release', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('0.14.0', '0.14.1')).toBeLessThan(0);
    expect(compareVersions('nonsense', '0.0.1')).toBeLessThan(0);
  });
});

class FakeSquirrel extends EventEmitter {
  feed: string | undefined;
  checks = 0;
  installs = 0;
  /** Fails the way Electron does with no Update.exe: an error event during the call. */
  failNow?: Error;
  setFeedURL(o: { url: string }) {
    this.feed = o.url;
  }
  checkForUpdates() {
    this.checks++;
    if (this.failNow) this.emit('error', this.failNow);
  }
  quitAndInstall() {
    this.installs++;
  }
}

describe('Updater', () => {
  let squirrel: FakeSquirrel;
  let published: UpdateStatus[];
  let remote: string | Error;
  let sizes: Map<string, number>;
  let updater: Updater;

  const make = (over: Partial<UpdaterDeps> = {}) =>
    new Updater({
      current: '0.14.0',
      appName: APP,
      latestFolder: LATEST,
      releaseFolder: (v) => `https://github.com/o/r/releases/download/v${v}`,
      fetchText: async (url) => {
        expect(url).toBe(`${LATEST}/RELEASES`);
        if (remote instanceof Error) throw remote;
        return remote;
      },
      squirrel,
      packagesDir: 'C:\\app\\packages',
      fileSize: async (file) => {
        const size = sizes.get(file);
        if (size === undefined) throw new Error('ENOENT');
        return size;
      },
      publish: (s) => published.push(s),
      now: () => 1234,
      ...over,
    });
  const state = () => updater.status().state;
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    squirrel = new FakeSquirrel();
    published = [];
    remote = releases(entry('0.15.0', 1000));
    sizes = new Map();
    updater = make();
  });
  afterEach(() => {
    updater.stop();
    vi.useRealTimers();
  });

  it('says so when GitHub has nothing newer, and leaves Squirrel alone', async () => {
    remote = releases(entry('0.14.0'), entry('0.13.1'));
    updater.check();
    await settle();
    expect(updater.status()).toEqual({ current: '0.14.0', state: 'up-to-date', checkedAt: 1234 });
    expect(published.map((s) => s.state)).toEqual(['checking', 'up-to-date']);
    expect(squirrel.checks).toBe(0);
  });

  it('points Squirrel at the new release itself, not the latest one, and downloads it once', async () => {
    updater.check();
    await settle();
    expect(updater.status()).toMatchObject({
      state: 'downloading',
      version: '0.15.0',
      received: 0,
      total: 1000,
    });
    expect(squirrel.feed).toBe('https://github.com/o/r/releases/download/v0.15.0');
    expect(squirrel.checks).toBe(1);
    // A second ask, or the 10-minute check, while it downloads doesn't download it again.
    updater.check();
    await settle();
    expect(squirrel.checks).toBe(1);
  });

  it("shows progress from the package Squirrel is writing, until it's done", async () => {
    updater.check();
    await settle();
    const file = path.join('C:\\app\\packages', `${APP}-0.15.0-full.nupkg`);
    await vi.advanceTimersByTimeAsync(PROGRESS_MS); // not there yet
    expect(updater.status()).toMatchObject({ received: 0 });
    sizes.set(file, 400);
    await vi.advanceTimersByTimeAsync(PROGRESS_MS);
    expect(updater.status()).toMatchObject({ state: 'downloading', received: 400, total: 1000 });
    sizes.set(file, 1000);
    await vi.advanceTimersByTimeAsync(PROGRESS_MS);
    squirrel.emit('update-downloaded');
    expect(updater.status()).toEqual({ current: '0.14.0', state: 'ready', version: '0.15.0' });
    // No more progress once it's ready.
    const count = published.length;
    sizes.set(file, 5);
    await vi.advanceTimersByTimeAsync(PROGRESS_MS * 3);
    expect(published.length).toBe(count);
  });

  it('once ready, checks no more and restarts only then', async () => {
    expect(() => updater.restart()).toThrow('No update is ready yet.');
    updater.check();
    await settle();
    expect(() => updater.restart()).toThrow('No update is ready yet.');
    squirrel.emit('update-downloaded');
    updater.check();
    await settle();
    expect(squirrel.checks).toBe(1);
    expect(state()).toBe('ready');
    expect(squirrel.installs).toBe(0);
    updater.restart();
    expect(squirrel.installs).toBe(1);
  });

  it('reports a failed download, and Try again starts over', async () => {
    updater.check();
    await settle();
    squirrel.emit('error', new Error('Update.exe exited with code -1'));
    expect(updater.status()).toMatchObject({
      state: 'failed',
      error: 'The download failed: Update.exe exited with code -1',
    });
    updater.check();
    await settle();
    expect(state()).toBe('downloading');
    expect(squirrel.checks).toBe(2);
  });

  it("stops reading progress when Squirrel fails at once, before it's begun", async () => {
    squirrel.failNow = new Error('Can not find Squirrel');
    const fileSize = vi.fn(async () => 0);
    updater = make({ fileSize });
    updater.check();
    await settle();
    expect(updater.status()).toMatchObject({
      state: 'failed',
      error: 'The download failed: Can not find Squirrel',
    });
    await vi.advanceTimersByTimeAsync(PROGRESS_MS * 3);
    expect(fileSize).not.toHaveBeenCalled();
  });

  it('stops checking and reading progress once stopped', async () => {
    const fileSize = vi.fn(async () => 0);
    updater = make({ fileSize });
    updater.start(0);
    await settle();
    expect(state()).toBe('downloading');
    updater.stop();
    const count = published.length;
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_MS * 2);
    expect(fileSize).not.toHaveBeenCalled();
    expect(squirrel.checks).toBe(1);
    expect(published.length).toBe(count);
  });

  it('reports being offline, or a release with no package, without asking Squirrel', async () => {
    remote = new Error("Couldn't reach GitHub: net::ERR_INTERNET_DISCONNECTED");
    updater.check();
    await settle();
    expect(updater.status()).toMatchObject({
      state: 'failed',
      error: "Couldn't reach GitHub: net::ERR_INTERNET_DISCONNECTED",
    });
    remote = releases('');
    updater.check();
    await settle();
    expect(updater.status()).toMatchObject({
      state: 'failed',
      error: 'The newest release on GitHub has no update package.',
    });
    expect(squirrel.checks).toBe(0);
  });

  it('fails, rather than waiting forever, if Squirrel finds nothing in the release', async () => {
    updater.check();
    await settle();
    squirrel.emit('update-not-available');
    expect(updater.status()).toMatchObject({ state: 'failed' });
  });

  it('ignores Squirrel events it did not ask for', async () => {
    squirrel.emit('update-downloaded');
    squirrel.emit('error', new Error('stray'));
    expect(state()).toBe('idle');
    expect(published).toEqual([]);
  });

  it('checks after the start delay, then every 10 minutes, skipping while busy', async () => {
    updater.start(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(published).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(squirrel.checks).toBe(1); // downloading
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_MS);
    expect(squirrel.checks).toBe(1);
    squirrel.emit('error', new Error('offline'));
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_MS);
    expect(squirrel.checks).toBe(2);
  });
});

describe('restarting to update', () => {
  // Kept in the store so every Restart to update button and Ctrl+K share it.
  const agent = (status: Agent['status']) => ({ id: status, status }) as Agent;
  const invoke = vi.fn(async () => undefined);
  const confirm = vi.fn(() => false);

  beforeEach(() => {
    invoke.mockClear();
    confirm.mockReset();
    vi.stubGlobal('window', { estate: { invoke }, confirm });
  });
  afterEach(() => vi.unstubAllGlobals());

  const load = async () => {
    const actions = await import('../../src/renderer/update-actions');
    const { useAgents } = await import('../../src/renderer/store/agents');
    const { useAppState } = await import('../../src/renderer/store/app');
    useAppState.setState({ restarting: false, error: null });
    const restarting = () => useAppState.getState().restarting;
    return { ...actions, useAgents, useAppState, restarting };
  };

  it('offers Update now only when a check can start', async () => {
    const { canCheck } = await load();
    const at = (state: string) => ({ current: '1.0.0', state }) as UpdateStatus;
    expect(['idle', 'up-to-date', 'failed'].map((s) => canCheck(at(s)))).toEqual([true, true, true]);
    expect(['off', 'checking', 'downloading', 'ready'].map((s) => canCheck(at(s)))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(canCheck(null)).toBe(false);
  });

  it('names how many agents are mid-task', async () => {
    const { restartQuestion } = await load();
    expect(restartQuestion([agent('idle'), agent('stopped'), agent('error')])).toBeNull();
    expect(restartQuestion([agent('thinking'), agent('idle')])).toBe(
      '1 agent is mid-task. Restarting to update stops it, as quitting does. Restart anyway?',
    );
    expect(
      restartQuestion([agent('editing'), agent('waiting_background'), agent('waiting_permission')]),
    ).toMatch(/^3 agents are mid-task\. Restarting to update stops them/);
  });

  it('names the dev servers it would stop, with or without busy agents', async () => {
    const { restartQuestion } = await load();
    const server = (status: DevServerInfo['status']) => ({ status }) as DevServerInfo;
    expect(restartQuestion([agent('idle')], [server('crashed')])).toBeNull();
    expect(restartQuestion([agent('idle')], [server('running')])).toBe(
      '1 dev server is running. Restarting to update stops it, as quitting does. Restart anyway?',
    );
    expect(restartQuestion([agent('thinking')], [server('running'), server('starting')])).toBe(
      '1 agent is mid-task and 2 dev servers are running. Restarting to update stops them, as quitting does. Restart anyway?',
    );
  });

  it('restarts straight away with no agent working', async () => {
    const { restartToUpdate, useAgents, restarting } = await load();
    useAgents.setState({ agents: [agent('idle')] });
    await restartToUpdate();
    expect(confirm).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('updates.restart', {});
    expect(restarting()).toBe(true);
  });

  it('restarts once, however many places are clicked while it quits', async () => {
    const { restartToUpdate, useAgents } = await load();
    useAgents.setState({ agents: [agent('thinking')] });
    confirm.mockReturnValue(true);
    await restartToUpdate();
    await restartToUpdate();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('lets you try again if the restart fails', async () => {
    const { restartToUpdate, useAgents, useAppState, restarting } = await load();
    useAgents.setState({ agents: [] });
    invoke.mockRejectedValueOnce(new Error('No update is ready yet.'));
    await restartToUpdate();
    expect(restarting()).toBe(false);
    expect(useAppState.getState().error).toMatch('No update is ready yet.');
    await restartToUpdate();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('asks first while an agent works, and only restarts on yes', async () => {
    const { restartToUpdate, useAgents } = await load();
    useAgents.setState({ agents: [agent('running_command')] });
    const { restarting } = await load();
    confirm.mockReturnValue(false);
    await restartToUpdate();
    expect(invoke).not.toHaveBeenCalled();
    expect(restarting()).toBe(false);
    confirm.mockReturnValue(true);
    await restartToUpdate();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith('updates.restart', {});
  });
});
