// Records as the UI sees them. Produced by src/core/db repositories.

import type { AgentStatus, EngineId, PermissionMode, PermissionRequest, TokenCounts } from './agent-events';

export type RoomKind = 'repo' | 'workspace';

export interface Room {
  id: string;
  name: string;
  kind: RoomKind;
  /** Repo root, or workspace folder. */
  path: string;
  /** Repos attached to a workspace room. Empty for repo rooms. */
  repos: string[];
  /** Issues in flight it allows: null uses the default setting, 0 is unlimited. */
  issueLimit: number | null;
  createdAt: number;
}

export interface Agent {
  id: string;
  /** Null for the majordomo, which isn't in any room. Workers stay in the room they were created in. */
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

/**
 * Where an open permission request would act: the agent's folder, and the file
 * the tool names, relative to that folder (null when outside it) and whether
 * it exists yet.
 */
export interface PermissionContext {
  cwd: string | null;
  file: { path: string; relative: string | null; exists: boolean } | null;
}

/** A message waiting in the majordomo's queue. `from` is null for the person's own. */
export interface QueuedMessage {
  id: string;
  text: string;
  from: string | null;
  /** The agents it's from, when it's from agents (see the message body's `fromAgentIds`). */
  fromAgentIds?: string[];
  queuedAt: number;
}

/** One entry in an agent's chat transcript. */
export type MessageBody =
  /** `from`: who sent it when it wasn't the person (the majordomo, or a worker reporting back). */
  /** `queuedAt`: when the person wrote it, if it waited in the majordomo's queue. */
  /** `fromAgentIds`: the agents a report is from. The chat adds their rooms as they are when shown,
      so nothing stored goes stale; messages without it (older ones, the app's) show `from` alone. */
  | { type: 'user'; text: string; from?: string; fromAgentIds?: string[]; queuedAt?: number }
  | { type: 'assistant'; text: string }
  | {
      type: 'tool';
      toolUseId: string;
      tool: string;
      input: unknown;
      ok?: boolean;
      summary?: string;
      /** Auto mode's classifier refused it, and why. */
      blocked?: string;
      startedAt: number;
      endedAt?: number;
    }
  | { type: 'turn_end'; result: 'success' | 'error' | 'interrupted'; text?: string }
  | { type: 'error'; message: string }
  /** Something the app did, such as handing the agent a task. Links to `agentId` if set. */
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

/** The Linear issue a task is for, as the majordomo looked it up. */
export interface IssueRef {
  id: string;
  title: string;
  url: string;
  /** Linear's git branch name for the issue. */
  branch?: string;
}

/** The time buttons' steps, in minutes, either way. */
export const ADJUST_STEPS = [5, 10, 15];

/** Time on one Harvest day. */
export interface DayTime {
  date: string; // YYYY-MM-DD, local
  hours: number;
}

/** An issue's time not yet logged, for the Time tab and the chat header. */
export interface IssueTime {
  issue: IssueRef;
  /** Kept by the app from activity, as of `asOf`. */
  trackedMs: number;
  /** Added (or, below zero, taken off) by hand. */
  adjustMs: number;
  asOf: number;
  /** An agent is working on it: the time keeps growing until the next update. */
  growing: boolean;
  /** It waits on the person (the majordomo reported on it). */
  waiting: boolean;
}

/** An issue's time from when it was done, for the majordomo to log. */
export interface IssueEntry {
  id: string;
  issueId: string;
  completedAt: number;
  days: DayTime[];
  sentAt: number | null;
}

/** What the Time tab shows: today so far, and each entry handed to the majordomo to log. */
export interface TimeHistory {
  today: DayTime;
  entries: Array<IssueEntry & { issue: IssueRef }>;
}

/** How many days what agents used in tokens is kept. */
export const TOKEN_USE_KEEP_DAYS = 90;

/** Tokens used over a stretch of time, and the compactions in it. */
export interface TokenTotals extends TokenCounts {
  compactions: number;
}

/** What the Time tab shows of tokens used: today and the last 7 days (today included), in all and per agent. */
export interface TokenReport {
  today: TokenTotals;
  week: TokenTotals;
  /** The majordomo first, then the most used in the 7 days. `name` is null for an agent whose room was removed. */
  agents: Array<{
    agentId: string;
    name: string | null;
    role: Agent['role'] | null;
    engine: EngineId;
    today: TokenTotals;
    week: TokenTotals;
  }>;
}

/** A task the majordomo handed to a worker. */
export interface Delegation {
  id: string;
  leadAgentId: string;
  workerAgentId: string;
  task: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  /** 'plan': work out how (any engine). 'work': do it (Claude only). */
  phase: 'plan' | 'work';
  /** Plans asked of several agents at once share this. */
  planGroup: string | null;
  issue: IssueRef | null;
  resultText: string | null;
  createdAt: number;
  finishedAt: number | null;
  /** When its answer (for a plan group, the comparison) reached the majordomo. */
  reportedAt: number | null;
}

/** What a Needs-you item is about. */
export type NeedsYouPayload =
  | ({ kind: 'permission' } & Pick<
      PermissionRequest,
      'requestId' | 'tool' | 'input' | 'title' | 'reason' | 'plan'
    >)
  | { kind: 'question'; question: string; options?: string[] }
  | { kind: 'error'; message: string }
  | { kind: 'done'; summary: string }
  /** The majordomo compared plans and waits for the person to choose. */
  | { kind: 'plans'; task: string }
  /** An issue is done: its agents can be archived and their worktrees removed. */
  | { kind: 'tidy'; issue: IssueRef; agentIds: string[] };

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

/** What `delegate` was asked, kept while the work waits for space in its room. */
export interface QueuedArgs {
  task: string;
  /** The agent to do it, or none: a new one in the room. */
  agent?: string;
  name?: string;
  engine: EngineId;
  issue: IssueRef;
  direct?: boolean;
  /** The goal it was handed out under (the person's message then). */
  goalId: string;
}

/** Work waiting for space in its room's limit on issues in flight. */
export interface QueuedWork {
  id: string;
  roomId: string;
  /** 1 is next. */
  position: number;
  args: QueuedArgs;
  queuedAt: number;
}

/** An issue in flight: handed out as work and not yet done or released. */
export interface InFlightIssue {
  issue: IssueRef;
  roomId: string;
  /** Its latest work delegation, and who has it. */
  delegationId: string;
  workerAgentId: string;
  since: number;
}

/** A room's issues in flight against its limit, and what waits. */
export interface RoomLoad {
  roomId: string;
  /** Null: unlimited. */
  limit: number | null;
  /** At or over its limit. */
  full: boolean;
  inFlight: InFlightIssue[];
  queue: QueuedWork[];
}
