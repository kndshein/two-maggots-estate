import { app, BrowserWindow, shell } from 'electron';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import { spawn } from 'node-pty';
import { EVENT_CHANNEL, PTY_CHANNEL_PREFIX } from '../shared/channels';
import { createApp, type App } from './app';
import { registerIpc } from './ipc';
import { showNotice } from './notifier';
import { carryOverLegacyData, LEGACY_DIR_NAME } from './legacy-data';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) app.quit();

app.setAppUserModelId('com.twomaggotsestate.app');

// Tests and trial runs can point the app at a throwaway data folder.
if (process.env.ESTATE_USER_DATA) app.setPath('userData', process.env.ESTATE_USER_DATA);
// Otherwise, bring the database over from the app's old name, once.
else carryOverLegacyData(path.join(app.getPath('appData'), LEGACY_DIR_NAME), app.getPath('userData'));

let core: App | undefined;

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
    if (url.startsWith('https://')) void shell.openExternal(url);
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

app.whenReady().then(() => {
  core = createApp({
    dataDir: app.getPath('userData'),
    spawnPty: (file, args, o) =>
      spawn(file, args, { name: 'xterm-256color', cwd: o.cwd, cols: o.cols, rows: o.rows, env: o.env }),
    notify: (notice) => showNotice(notice, (agentId) => core?.hub.publish({ type: 'open-agent', agentId })),
    terminalData: (id, data) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(PTY_CHANNEL_PREFIX + id, data);
    },
  });
  registerIpc(core);
  core.hub.subscribe((event) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(EVENT_CHANNEL, event);
  });
  void core.refreshLogins();

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Graceful shutdown: interrupt and close every session before exiting.
let quitting = false;
app.on('before-quit', (e) => {
  if (quitting || !core) return;
  e.preventDefault();
  quitting = true;
  const done = core.close().catch((err) => console.error('[estate] shutdown failed', err));
  const timeout = new Promise((r) => setTimeout(r, 8_000));
  void Promise.race([done, timeout]).finally(() => app.quit());
});
