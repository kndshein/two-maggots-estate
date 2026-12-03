// Records as the UI sees them. Produced by src/core/db repositories.

import type { AgentStatus, EngineId, PermissionMode } from './agent-events';

export type RoomKind = 'repo' | 'workspace';

export interface Room {
  id: string;
  name: string;
  kind: RoomKind;
  /** Repo root, or workspace folder. */
  path: string;
  /** Repos attached to a workspace room. Empty for repo rooms. */
  repos: string[];
  createdAt: number;
}

export interface Agent {
  id: string;
  roomId: string;
  name: string;
  engine: EngineId;
  model: string | null;
  role: 'worker' | 'lead';
  sessionId: string | null;
  status: AgentStatus;
  /** Its own git worktree and branch, for agents in repo rooms. */
  worktreePath: string | null;
  branch: string | null;
  permissionMode: PermissionMode;
  createdAt: number;
  archivedAt: number | null;
}

/** One entry in an agent's chat transcript. */
export type MessageBody =
  | { type: 'user'; text: string }
  | { type: 'assistant'; text: string }
  | {
      type: 'tool';
      toolUseId: string;
      tool: string;
      input: unknown;
      ok?: boolean;
      summary?: string;
      startedAt: number;
      endedAt?: number;
    }
  | { type: 'turn_end'; result: 'success' | 'error' | 'interrupted'; text?: string }
  | { type: 'error'; message: string };

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system';

export interface ChatMessage {
  id: string;
  agentId: string;
  role: MessageRole;
  body: MessageBody;
  createdAt: number;
}

export function roleForBody(body: MessageBody): MessageRole {
  switch (body.type) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'tool':
      return 'tool';
    default:
      return 'system';
  }
}
