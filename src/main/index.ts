import { app, BrowserWindow, shell } from 'electron';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import { spawnPty } from './pty';
import { EVENT_CHANNEL, PTY_CHANNEL_PREFIX } from '../shared/channels';
import { createApp, type App } from './app';
import { registerIpc } from './ipc';
import { showNotice } from './notifier';
import { carryOverLegacyData, LEGACY_DIR_NAME } from './legacy-data';
import { appUserModelId } from './app-id';
import { startUpdates } from './updates';
import { linearSecrets } from './linear-secrets';
import { externalLink } from '../shared/links';

app.setAppUserModelId(appUserModelId(app.isPackaged));

// Tests and trial runs can point the app at a throwaway data folder. Set it
// first: the single-instance lock below is per data folder.
if (process.env.ESTATE_USER_DATA) app.setPath('userData', process.env.ESTATE_USER_DATA);

// Run only as the one copy for this data folder, and not when Squirrel starts
// the app just to make or remove shortcuts (install, update, uninstall).
// Anything else quits before touching the data. A second launch (the Start
// Menu, or a clicked notification) hands over to the running copy instead.
let core: App | undefined;

const shouldRun = !started && app.requestSingleInstanceLock();
if (shouldRun) run();
else app.quit();

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'Two Maggots Estate',
    backgroundColor: '#2b1d14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Links open in the person's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const link = externalLink(url);
    if (link)
      shell.openExternal(link).catch((err) => console.error('[estate] could not open link', link, err));
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    void win.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
  }
  return win;
}

function run(): void {
  // Bring the database over from the app's old name, once.
  if (!process.env.ESTATE_USER_DATA) {
    carryOverLegacyData(path.join(app.getPath('appData'), LEGACY_DIR_NAME), app.getPath('userData'));
  }

  // Launched again: come forward, and show what's waiting, if anything.
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (core && core.needsYou.list().length > 0) core.hub.publish({ type: 'show-needs-you' });
  });

  app.whenReady().then(() => {
    core = createApp({
      dataDir: app.getPath('userData'),
      linearSecrets: linearSecrets(app.getPath('userData')),
      openBrowser: (url) => shell.openExternal(url),
      spawnPty,
      notify: (notice) => showNotice(notice, (agentId) => core?.hub.publish({ type: 'open-agent', agentId })),
      terminalData: (id, data) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send(PTY_CHANNEL_PREFIX + id, data);
      },
    });
    registerIpc(core);
    core.hub.subscribe((event) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(EVENT_CHANNEL, event);
    });
    // Once logins are known the majordomo can start: hand it what didn't reach it before the last quit.
    void core
      .refreshLogins()
      .catch((err) => console.error('[estate] login check failed', err))
      .then(() => {
        core?.lead.resendLostPlans();
        core?.time.resendUnsent();
      })
      .catch((err) => console.error('[estate] could not resend to the majordomo', err));

    createWindow();
    startUpdates((status) => core?.hub.publish({ type: 'update-status', status }));
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Graceful shutdown: interrupt and close every session before exiting. A
  // second quit while that runs (closing the window again, restarting to
  // update) waits for the same close instead of cutting it short.
  let closing: Promise<unknown> | undefined;
  let closed = false;
  app.on('before-quit', (e) => {
    if (closed || !core) return;
    e.preventDefault();
    if (closing) return;
    const done = core.close().catch((err) => console.error('[estate] shutdown failed', err));
    const timeout = new Promise((r) => setTimeout(r, 8_000));
    closing = Promise.race([done, timeout]).finally(() => {
      closed = true;
      app.quit();
    });
  });
}
