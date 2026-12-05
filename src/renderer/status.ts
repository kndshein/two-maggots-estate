import type { AgentStatus, EngineId } from '../shared/agent-events';

export const ENGINE_LABEL: Record<EngineId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  queued: 'Queued',
  starting: 'Starting',
  thinking: 'Thinking',
  reading: 'Reading',
  editing: 'Editing',
  running_command: 'Running a command',
  waiting_permission: 'Needs you',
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
];
