// Engine-agnostic agent event types. Shared by core (which produces them) and
// the renderer (which draws them). `src/core/engines/types.ts` re-exports these
// as part of the adapter contract.

import type { Question } from './questions';

export type EngineId = 'claude' | 'codex' | 'antigravity';

/** Engines the app can run today. */
export const AVAILABLE_ENGINES = ['claude', 'antigravity'] as const;

export type AgentStatus =
  /** Waiting for a free slot: the engine's concurrency cap is reached. */
  | 'queued'
  | 'starting'
  | 'thinking'
  | 'reading'
  | 'editing'
  | 'running_command'
  | 'waiting_permission'
  /** Its turn ended, but work it started in the background (a command, a subagent) still runs; it picks up when that ends. */
  | 'waiting_background'
  | 'idle'
  | 'error'
  | 'stopped';

/** A command or subagent the session runs in the background. */
export interface BackgroundTask {
  id: string;
  description: string;
}

export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  /** With `partial: true`, `text` is a delta to append to the reply being typed. Without it, `text` is a whole text block. */
  | { kind: 'assistant_text'; text: string; partial?: boolean }
  | { kind: 'tool_start'; toolUseId: string; tool: string; input: unknown }
  /** `blocked`: auto mode's classifier refused the call, and why. */
  | { kind: 'tool_end'; toolUseId: string; ok: boolean; summary?: string; blocked?: string }
  | ({ kind: 'permission_request' } & Omit<PermissionRequest, 'agentId'>)
  /** The engine stopped waiting on a prompt (say, Claude cancelled the call): it can't be answered any more. */
  | { kind: 'permission_cancelled'; requestId: string }
  | { kind: 'status'; status: AgentStatus }
  /** `background`: work the session started in the background that was still running when the turn ended. */
  | {
      kind: 'turn_end';
      result: 'success' | 'error' | 'interrupted';
      text?: string;
      background?: BackgroundTask[];
    }
  /** Everything the session runs in the background now (replaces the last list). */
  | { kind: 'background'; tasks: BackgroundTask[] }
  /** A background task ended. */
  | { kind: 'background_done'; taskId: string; status: 'completed' | 'failed' | 'stopped'; summary: string }
  | { kind: 'error'; message: string }
  /** Something the person should know that isn't a failure, shown as a note in the chat. */
  | { kind: 'notice'; text: string }
  /** The session moved to another mode the person chose (approving a plan leaves plan mode). */
  | { kind: 'mode'; mode: PermissionMode }
  /** The account's plan or usage limits, as the engine reports them mid-session. */
  | { kind: 'usage'; usage: EngineUsage }
  /** What a turn used, per model, and how many times the session compacted its conversation in it. */
  | { kind: 'tokens'; models: ModelTokens[]; compactions: number };

/** Tokens as the engines count them. Cache reads and writes aren't in `input`. */
export interface TokenCounts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface ModelTokens extends TokenCounts {
  model: string;
}

/** How much of one usage limit is left. */
export interface UsageLimit {
  window: '5-hour' | 'weekly';
  /** 0–100. */
  leftPercent: number;
  /** Epoch ms, if known. */
  resetsAt?: number;
}

/** What an engine tells about the account: shown the same way for every engine. */
export interface EngineUsage {
  /** Like "Claude Max" or "Google AI Pro". */
  plan?: string;
  limits?: UsageLimit[];
}

/**
 * How an agent asks before using tools. 'auto': a classifier approves or
 * blocks each call, and asks when it can't tell. Never 'bypassPermissions',
 * which approves everything unchecked.
 */
export const PERMISSION_MODES = ['auto', 'default', 'acceptEdits', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** The mode new agents start in. */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

export interface PermissionRequest {
  requestId: string;
  agentId: string;
  tool: string;
  input: unknown;
  /** The engine's own sentence for the request, when it gives one. */
  title?: string;
  /** Why it asks, when the engine says (in auto mode: why the classifier didn't approve it). */
  reason?: string;
  /** It asks to approve a plan (leaving plan mode): only the person may answer it. */
  plan?: boolean;
  /** Why only the person may answer it (say, one of their own `ask` rules made it ask), if so. */
  personOnly?: string;
  /** It asks the person questions (Claude Code's AskUserQuestion): answered, not allowed or denied. */
  questions?: Question[];
}

/** An open prompt as the app shows it (in the agent's chat and in Needs you). */
export type ShownPermission = Pick<
  PermissionRequest,
  'requestId' | 'tool' | 'input' | 'title' | 'reason' | 'plan' | 'questions'
>;

export type PermissionDecision =
  { behavior: 'allow'; updatedInput?: unknown } | { behavior: 'deny'; message: string };
