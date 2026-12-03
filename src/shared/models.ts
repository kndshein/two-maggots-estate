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
  /** Null for the majordomo, which isn't in any room. Workers can be moved between rooms. */
  roomId: string | null;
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
  /** `from`: who sent it when it wasn't the person (the majordomo, or a worker reporting back). */
  | { type: 'user'; text: string; from?: string }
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
  | { type: 'error'; message: string }
  /** Something the app did, such as moving the agent or handing it a task. Links to `agentId` if set. */
  | { type: 'note'; text: string; agentId?: string };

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

/** A task the majordomo handed to a worker. */
export interface Delegation {
  id: string;
  leadAgentId: string;
  workerAgentId: string;
  task: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  resultText: string | null;
  createdAt: number;
  finishedAt: number | null;
}

/** What a Needs-you item is about. */
export type NeedsYouPayload =
  | { kind: 'permission'; requestId: string; tool: string; input: unknown }
  | { kind: 'question'; question: string; options?: string[] }
  | { kind: 'error'; message: string }
  | { kind: 'done'; summary: string };

export type NeedsYouKind = NeedsYouPayload['kind'];

/** Something waiting on the person. Open until resolved. */
export type NeedsYouItem = NeedsYouPayload & {
  id: string;
  agentId: string;
  createdAt: number;
  resolvedAt: number | null;
};

/** Do-not-disturb hours, local time, as HH:MM. The window may cross midnight. */
export interface DoNotDisturb {
  enabled: boolean;
  start: string;
  end: string;
}
