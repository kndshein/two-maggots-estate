// Engine-agnostic agent event types. Shared by core (which produces them) and
// the renderer (which draws them). `src/core/engines/types.ts` re-exports these
// as part of the adapter contract.

export type EngineId = 'claude' | 'codex' | 'antigravity';

export type AgentStatus =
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
  | { kind: 'error'; message: string };

export interface PermissionRequest {
  requestId: string;
  agentId: string;
  tool: string;
  input: unknown;
}

export type PermissionDecision =
  { behavior: 'allow'; updatedInput?: unknown } | { behavior: 'deny'; message: string };
