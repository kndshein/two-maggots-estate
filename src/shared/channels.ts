// IPC channel names. Kept apart from ipc.ts so the preload bundle stays free of zod.

export const INVOKE_CHANNEL = 'estate:invoke';
export const EVENT_CHANNEL = 'estate:event';
/** Terminal output streams on `estate:pty:<terminal id>`. */
export const PTY_CHANNEL_PREFIX = 'estate:pty:';
