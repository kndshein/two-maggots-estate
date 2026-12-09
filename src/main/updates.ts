// Updates from this repo's GitHub releases (see updater.ts). The installed app
// checks when it starts and every 10 minutes, or when the person asks (Update
// now), and downloads a new version in the background. Only the person's
// click restarts into it; otherwise the next start does.

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { app, autoUpdater, net } from 'electron';
import type { UpdateStatus } from '../shared/ipc';
import { GITHUB_REPO, SQUIRREL_NAME } from './app-id';
import { Updater } from './updater';

const RELEASES = `https://github.com/${GITHUB_REPO.owner}/${GITHUB_REPO.name}/releases`;

let updater: Updater | undefined;

/** Starts checking (installed copies on Windows only). `publish` gets every change. */
export function startUpdates(publish: (status: UpdateStatus) => void): void {
  if (!app.isPackaged || process.platform !== 'win32') return;
  updater = new Updater({
    current: app.getVersion(),
    appName: SQUIRREL_NAME,
    latestFolder: `${RELEASES}/latest/download`,
    releaseFolder: (version) => `${RELEASES}/download/v${version}`,
    fetchText: async (url) => {
      let res: Response;
      try {
        res = await net.fetch(url, { signal: AbortSignal.timeout(30_000) });
      } catch (err) {
        throw new Error(`Couldn't reach GitHub: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
      if (!res.ok) {
        const answer = [res.status, res.statusText].filter(Boolean).join(' ');
        throw new Error(
          res.status === 404
            ? `GitHub has no update list for the newest release (${answer}).`
            : `GitHub answered ${answer}.`,
        );
      }
      return res.text();
    },
    squirrel: autoUpdater,
    // The app runs from %LOCALAPPDATA%\<SQUIRREL_NAME>\app-<version>; Squirrel downloads beside it.
    packagesDir: path.join(path.dirname(process.execPath), '..', 'packages'),
    fileSize: async (file) => (await stat(file)).size,
    publish,
  });
  // Right after installing, Squirrel holds a lock on the app for a few seconds
  // and update checks fail until it lets go (Electron's autoUpdater docs).
  updater.start(process.argv.includes('--squirrel-firstrun') ? 10_000 : 0);
}

export function updateStatus(): UpdateStatus {
  return updater?.status() ?? { current: app.getVersion(), state: 'off' };
}

function installed(): Updater {
  if (!updater) throw new Error('Updates only work in the installed app.');
  return updater;
}

/** Settings hears how it goes from the update-status events. */
export function checkForUpdate(): void {
  installed().check();
}

/** Quits (closing every session, as any quit does) and starts the new version. */
export function restartToUpdate(): void {
  installed().restart();
}
