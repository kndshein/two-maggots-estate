// Updates from this repo's GitHub releases, through Electron's free update
// service. The installed app downloads a new version in the background; it's
// applied when the person restarts (or the next time the app starts).

import { app, autoUpdater } from 'electron';
import { updateElectronApp, UpdateSourceType } from 'update-electron-app';
import { GITHUB_REPO } from './app-id';

let ready = false;

/** Starts checking (installed copies on Windows only). `onReady` runs once an update is downloaded. */
export function startUpdates(onReady: () => void): void {
  if (!app.isPackaged || process.platform !== 'win32') return;
  autoUpdater.on('update-downloaded', () => {
    ready = true;
    onReady();
  });
  const start = () =>
    updateElectronApp({
      updateSource: {
        type: UpdateSourceType.ElectronPublicUpdateService,
        repo: `${GITHUB_REPO.owner}/${GITHUB_REPO.name}`,
      },
      // The status bar offers the restart; a dialog would interrupt.
      notifyUser: false,
    });
  // Right after installing, Squirrel holds a lock on the app for a few seconds
  // and update checks fail until it lets go (Electron's autoUpdater docs).
  if (process.argv.includes('--squirrel-firstrun')) setTimeout(start, 10_000);
  else start();
}

export function updateReady(): boolean {
  return ready;
}

/** Quits (closing every session, as any quit does) and starts the new version. */
export function restartToUpdate(): void {
  if (!ready) throw new Error('No update is ready yet.');
  autoUpdater.quitAndInstall();
}
