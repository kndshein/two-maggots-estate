// The Electron side of Needs-you: native notifications that open the thread
// or agent they're about when clicked, and the taskbar overlay badge with the
// count of what waits (NeedsYouService.count).

import { BrowserWindow, nativeImage, Notification } from 'electron';
import type { Notice } from '../core/notify/needs-you';

function mainWindow(): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows()[0];
}

/**
 * Shows a notice; clicking it brings the app forward and opens its thread
 * (with `openThread`), else its agent.
 */
export function showNotice(
  notice: Notice,
  openAgent: (agentId: string) => void,
  openThread?: (threadId: string) => void,
): void {
  const win = mainWindow();
  if (win && !win.isFocused()) win.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: notice.title, body: notice.body, silent: false });
  n.on('click', () => {
    const w = mainWindow();
    if (w) {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    }
    if (notice.threadId && openThread) openThread(notice.threadId);
    else if (notice.agentId) openAgent(notice.agentId);
  });
  n.show();
}

/** The taskbar badge (Windows overlay icon). The renderer draws the image. */
export function setBadge(count: number, image: string | null): void {
  const win = mainWindow();
  if (!win) return;
  if (count === 0 || !image) {
    win.setOverlayIcon(null, '');
    return;
  }
  win.setOverlayIcon(
    nativeImage.createFromDataURL(image),
    `${count} thing${count === 1 ? '' : 's'} need you`,
  );
}
