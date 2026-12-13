import type { AgentStatus, EngineId, PermissionMode } from '../shared/agent-events';
import { lab } from './lab/flags';

export const ENGINE_LABEL: Record<EngineId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** Each permission mode, for the chat's mode menu and Settings. */
export const PERMISSION_LABEL: Record<PermissionMode, string> = {
  auto: 'Auto (a classifier approves)',
  default: 'Ask before every tool',
  acceptEdits: 'Accept file edits',
  plan: 'Plan only (no changes)',
};

/**
 * A mode's name in the menus. ME-93 lab, round five (r5-mode-short): without the
 * bracketed explanation, which the menu's tooltip gives instead.
 */
export const permissionLabel = (mode: PermissionMode): string =>
  lab('r5-mode-short') ? PERMISSION_LABEL[mode].replace(/ \(.*\)$/, '') : PERMISSION_LABEL[mode];

export const STATUS_LABEL: Record<AgentStatus, string> = {
  queued: 'Queued',
  starting: 'Starting',
  thinking: 'Thinking',
  reading: 'Reading',
  editing: 'Editing',
  running_command: 'Running a command',
  waiting_permission: 'Needs you',
  waiting_background: 'Waiting on background work',
  idle: 'Idle',
  error: 'Error',
  stopped: 'Stopped',
};

export const BUSY_STATUSES: AgentStatus[] = [
  'queued',
  'starting',
  'thinking',
  'reading',
  'editing',
  'running_command',
  'waiting_permission',
  // Interrupt stops its background work, and archiving waits for it.
  'waiting_background',
];
