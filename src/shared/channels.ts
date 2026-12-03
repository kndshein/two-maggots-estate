// IPC channel names. Kept apart from ipc.ts so the preload bundle stays free of zod.

export const INVOKE_CHANNEL = 'twerk:invoke';
export const EVENT_CHANNEL = 'twerk:event';
/** Terminal output streams on `twerk:pty:<terminal id>`. */
export const PTY_CHANNEL_PREFIX = 'twerk:pty:';
