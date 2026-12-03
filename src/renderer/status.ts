import type { AgentStatus } from '../shared/agent-events';

export const STATUS_LABEL: Record<AgentStatus, string> = {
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
  'thinking',
  'reading',
  'editing',
  'running_command',
  'waiting_permission',
];
