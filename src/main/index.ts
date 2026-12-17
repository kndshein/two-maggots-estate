import { app, BrowserWindow, dialog, powerMonitor, shell } from 'electron';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import { spawnPty } from './pty';
import { EVENT_CHANNEL, PTY_CHANNEL_PREFIX } from '../shared/channels';
import { createApp, type App } from './app';
import { chooseFolder, type FolderChoice } from './data-folder';
import { fillSample } from './sample-data';
import { registerIpc } from './ipc';
import { showNotice } from './notifier';
import { carryOverLegacyData, LEGACY_DIR_NAME } from './legacy-data';
import { appUserModelId } from './app-id';
import { startUpdates } from './updates';
import { linearSecrets } from './linear-secrets';
import { externalLink } from '../shared/links';

app.setAppUserModelId(appUserModelId(app.isPackaged));

// Electron's own choice, so the installed app's usual folder.
const usual = app.getPath('userData');
const choice = chooseFolder({
  installed: app.isPackaged,
  usual,
  appData: app.getPath('appData'),
  env: process.env,
});
// Set first: the single-instance lock below is per data folder.
if (!('refused' in choice)) app.setPath('userData', choice.folder);

// Run only as the one copy for this data folder, and not when Squirrel starts
// the app just to make or remove shortcuts (install, update, uninstall).
// Anything else quits before touching the data. A second launch (the Start
// Menu, or a clicked notification) hands over to the running copy instead.
let core: App | undefined;

if ('refused' in choice) refuse(choice.refused);
else if (!started && app.requestSingleInstanceLock()) run(choice);
else app.quit();

/** Says why it won't open, and ends without touching any data. */
function refuse(why: string): void {
  console.error('[estate]', why);
  dialog.showErrorBox('Two Maggots Estate can’t open this data folder', why);
  app.exit(1);
}

/** Flexoki's page colours (styles.css): what shows before the page paints, or while it resizes. */
const pageColour = (dark: boolean) => (dark ? '#100f0f' : '#f2f0e5');

/**
 * `dark`: the person's theme, which the page takes from its URL before it first
 * paints, so it doesn't flash the other one while settings load.
 */
function createWindow(dark: boolean): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'Two Maggots Estate',
    backgroundColor: pageColour(dark),
    // No title bar or menu: the page's headers drag the window, and it draws its own buttons.
    titleBarStyle: 'hidden',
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

  const query: Record<string, string> = dark ? { dark: '1' } : {};
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), { query });
  }
  return win;
}

function run({ folder, sample, legacy }: Extract<FolderChoice, { folder: string }>): void {
  if (sample) {
    try {
      fillSample(folder);
    } catch (err) {
      return refuse(err instanceof Error ? err.message : String(err));
    }
  }
  // Bring the database over from the app's old name, once.
  if (legacy) carryOverLegacyData(path.join(app.getPath('appData'), LEGACY_DIR_NAME), folder);

  // Launched again: come forward, and show what's waiting, if anything.
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (core && core.needsYou.waiting().length > 0) core.hub.publish({ type: 'show-needs-you' });
  });

  app.whenReady().then(() => {
    core = createApp({
      dataDir: folder,
      folder: { installed: app.isPackaged, usual },
      linearSecrets: linearSecrets(folder),
      openBrowser: (url) => shell.openExternal(url),
      // Only an unpackaged dev build may be pointed at a fake Linear: a packaged one always uses the real one.
      linearUrl: app.isPackaged ? undefined : process.env.ESTATE_LINEAR_MCP_URL,
      spawnPty,
      notify: (notice) =>
        showNotice(
          notice,
          (agentId) => core?.hub.publish({ type: 'open-agent', agentId }),
          (threadId) => core?.hub.publish({ type: 'show-thread', threadId }),
        ),
      terminalData: (id, data) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send(PTY_CHANNEL_PREFIX + id, data);
      },
    });
    registerIpc(core);
    // Sleep isn't testing: a UAT timer stops (the save ticks stopping would catch it later too).
    powerMonitor.on('suspend', () => core?.live?.suspend());
    core.hub.subscribe((event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(EVENT_CHANNEL, event);
        // The theme changed in Settings: the window's own colour follows, as it shows while it resizes.
        if (event.type === 'settings-changed' && event.key === 'appearance.dark')
          win.setBackgroundColor(pageColour(event.settings['appearance.dark']));
      }
    });
    void core.live
      ?.carryOn()
      .catch((err) => console.error('[estate] could not resend to the majordomo', err));

    const dark = () => core?.settings.get('appearance.dark') ?? false;
    createWindow(dark());
    startUpdates((status) => core?.hub.publish({ type: 'update-status', status }));
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(dark());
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
