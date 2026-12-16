// Updating to the newest GitHub release. The app reads the release's RELEASES
// file itself, straight from GitHub (Electron's update service caches releases
// and can lag behind a new one), then has Squirrel download and verify the
// package from that release. Electron reports no download progress on
// Windows, so progress is the size of the package Squirrel is writing.
// Kept free of Electron (updates.ts wires it in) so it can be tested.

import path from 'node:path';
import type { UpdateState, UpdateStatus } from '../shared/ipc';
import { escapeRegExp } from '../shared/regexp';

/** How often the app checks on its own. */
export const UPDATE_CHECK_MS = 10 * 60_000;
/** How often the download's progress is read. */
export const PROGRESS_MS = 500;

/** One full package listed in a RELEASES file. */
export interface Release {
  version: string;
  file: string;
  size: number;
}

/**
 * The newest full package in a RELEASES file: lines of `SHA1 file size`,
 * where `file` is `<appName>-<version>-full.nupkg`. GitHub serves it with a
 * byte-order mark.
 */
export function newestRelease(text: string, appName: string): Release | undefined {
  const full = new RegExp(`^${escapeRegExp(appName)}-(.+)-full\\.nupkg$`);
  let newest: Release | undefined;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [, file, size] = line.trim().split(/\s+/);
    const version = file?.match(full)?.[1];
    if (!version || !parseVersion(version) || !/^\d+$/.test(size ?? '')) continue;
    if (!newest || compareVersions(version, newest.version) > 0)
      newest = { version, file: file!, size: Number(size) };
  }
  return newest;
}

function parseVersion(v: string): { parts: number[]; pre?: string } | undefined {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : undefined;
}

/**
 * Orders by major, minor and patch number. A prerelease comes before its
 * release, and two prereleases compare as text (beta.10 before beta.2), which
 * is enough since only full releases are published as the latest. An
 * unreadable version sorts first.
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x.parts[i] !== y.parts[i]) return x.parts[i]! - y.parts[i]!;
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** The parts of Electron's autoUpdater this uses. */
export interface Squirrel {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: 'update-downloaded' | 'update-not-available', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export interface UpdaterDeps {
  /** The version running now. */
  current: string;
  /** Squirrel's name for the app: package files start with it. */
  appName: string;
  /** The folder holding the newest release's RELEASES file. */
  latestFolder: string;
  /** The folder holding this release's files, for Squirrel. */
  releaseFolder: (version: string) => string;
  /** Rejects with a message fit to show as is. */
  fetchText: (url: string) => Promise<string>;
  squirrel: Squirrel;
  /** Where Squirrel writes the packages it downloads. */
  packagesDir: string;
  fileSize: (file: string) => Promise<number>;
  publish: (status: UpdateStatus) => void;
  now?: () => number;
}

export class Updater {
  private state: UpdateState = { state: 'idle' };
  private progress?: ReturnType<typeof setInterval>;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(private readonly deps: UpdaterDeps) {
    const { squirrel } = deps;
    squirrel.on('update-downloaded', () => {
      if (this.state.state !== 'downloading') return;
      this.set({ state: 'ready', version: this.state.version });
    });
    squirrel.on('update-not-available', () => {
      if (this.state.state !== 'downloading') return;
      this.set({ state: 'failed', error: `Squirrel found no update in v${this.state.version}'s release.` });
    });
    squirrel.on('error', (err) => {
      if (this.state.state !== 'downloading') {
        console.error('[estate] updater error', err);
        return;
      }
      this.set({ state: 'failed', error: `The download failed: ${err.message}` });
    });
  }

  status(): UpdateStatus {
    return { current: this.deps.current, ...this.state };
  }

  /** Checks after `delayMs`, then every UPDATE_CHECK_MS. */
  start(delayMs: number): void {
    this.timers.push(
      setTimeout(() => {
        this.check();
        this.timers.push(setInterval(() => this.check(), UPDATE_CHECK_MS));
      }, delayMs),
    );
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.stopProgress();
  }

  /**
   * Checks now, and downloads a newer release. Does nothing while a check or
   * download is under way (a second Squirrel check would download it again),
   * or once an update is ready: the restart, or the next start, applies it and
   * that version checks again.
   */
  check(): void {
    if (['checking', 'downloading', 'ready'].includes(this.state.state)) return;
    void this.run();
  }

  restart(): void {
    if (this.state.state !== 'ready') throw new Error('No update is ready yet.');
    this.deps.squirrel.quitAndInstall();
  }

  private async run(): Promise<void> {
    const { deps } = this;
    this.set({ state: 'checking' });
    let release: Release | undefined;
    try {
      release = newestRelease(await deps.fetchText(`${deps.latestFolder}/RELEASES`), deps.appName);
    } catch (err) {
      this.set({ state: 'failed', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (!release) {
      this.set({ state: 'failed', error: 'The newest release on GitHub has no update package.' });
      return;
    }
    if (compareVersions(release.version, deps.current) <= 0) {
      this.set({ state: 'up-to-date', checkedAt: (deps.now ?? Date.now)() });
      return;
    }
    this.set({ state: 'downloading', version: release.version, received: 0, total: release.size });
    try {
      deps.squirrel.setFeedURL({ url: deps.releaseFolder(release.version) });
      deps.squirrel.checkForUpdates();
    } catch (err) {
      this.set({
        state: 'failed',
        error: `The download failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    // Squirrel reports some failures (no Update.exe, say) as an error event
    // during checkForUpdates, which has already marked the download failed.
    if (this.state.state !== 'downloading') return;
    this.watchProgress(release);
  }

  private watchProgress(release: Release): void {
    const file = path.join(this.deps.packagesDir, release.file);
    this.progress = setInterval(() => {
      void this.deps.fileSize(file).then(
        (size) => {
          const s = this.state;
          if (s.state !== 'downloading' || s.version !== release.version) return;
          const received = Math.min(size, s.total);
          if (received !== s.received) this.set({ ...s, received });
        },
        // Not there yet: Squirrel is still reading the release's RELEASES.
        () => {},
      );
    }, PROGRESS_MS);
  }

  private stopProgress(): void {
    clearInterval(this.progress);
    this.progress = undefined;
  }

  private set(state: UpdateState): void {
    if (state.state !== 'downloading') this.stopProgress();
    this.state = state;
    this.deps.publish(this.status());
  }
}
