// Engine-agnostic agent event types. Shared by core (which produces them) and
// the renderer (which draws them). `src/core/engines/types.ts` re-exports these
// as part of the adapter contract.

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
  | 'idle'
  | 'error'
  | 'stopped';

export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  /** With `partial: true`, `text` is a delta to append to the reply being typed. Without it, `text` is a whole text block. */
  | { kind: 'assistant_text'; text: string; partial?: boolean }
  | { kind: 'tool_start'; toolUseId: string; tool: string; input: unknown }
  | { kind: 'tool_end'; toolUseId: string; ok: boolean; summary?: string }
  | { kind: 'permission_request'; requestId: string; tool: string; input: unknown }
  | { kind: 'status'; status: AgentStatus }
  | { kind: 'turn_end'; result: 'success' | 'error' | 'interrupted'; text?: string }
  | { kind: 'error'; message: string }
  /** The account's plan or usage limits, as the engine reports them mid-session. */
  | { kind: 'usage'; usage: EngineUsage };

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
 * How an agent asks before using tools. Never 'bypassPermissions': only a
 * click in the UI approves a tool (hard rule).
 */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface PermissionRequest {
  requestId: string;
  agentId: string;
  tool: string;
  input: unknown;
}

export type PermissionDecision =
  { behavior: 'allow'; updatedInput?: unknown } | { behavior: 'deny'; message: string };
