// The adapter contract (BUILD_SPEC section 4). Engine-agnostic: nothing in
// here knows a vendor's wire format. Every engine (Claude now, Codex and
// Antigravity in phase 6) implements EngineInfo.

import type {
  AgentEvent,
  AgentStatus,
  EngineId,
  PermissionDecision,
  PermissionRequest,
} from '../../shared/agent-events';

export type { AgentEvent, AgentStatus, EngineId, PermissionDecision, PermissionRequest };

export interface LoginStatus {
  ok: boolean;
  detail: string;
}

export interface EngineInfo {
  id: EngineId;
  displayName: string;
  /** Checks the CLI is installed and logged in with a subscription account. */
  checkLogin(): Promise<LoginStatus>;
  capabilities: {
    structuredChat: boolean; // false => terminal-only
    permissionRequests: boolean;
    interrupt: boolean;
    resume: boolean;
    mcpTools: boolean; // can be the lead / receive app MCP tools
  };
  /** Command + args to open the real TUI in a PTY, resuming a session if given. */
  terminalCommand(opts: { cwd: string; sessionId?: string }): { file: string; args: string[] };
  start(opts: StartOptions): Promise<AgentSession>;
}

export interface StartOptions {
  agentId: string;
  cwd: string; // room folder or the agent's worktree
  model?: string;
  resumeSessionId?: string;
  systemPromptAppend?: string; // e.g. agent name/role
  mcpServers?: Record<string, unknown>; // app-provided tools (lead)
  onPermission: (req: PermissionRequest) => Promise<PermissionDecision>;
}

export interface AgentSession {
  readonly sessionId: Promise<string>; // resolves once the engine reports it
  events: AsyncIterable<AgentEvent>; // normalised stream, ends when the session ends
  send(text: string): Promise<void>; // works mid-task (steering)
  interrupt(): Promise<void>;
  stop(): Promise<void>; // graceful, then kill after timeout
}

/**
 * Status for a tool call, derived from the tool's name. The office animates
 * from AgentStatus only, so engines map their own tool names onto these.
 */
export function statusForTool(tool: string): AgentStatus {
  switch (tool) {
    case 'Read':
    case 'Glob':
    case 'Grep':
    case 'WebFetch':
    case 'WebSearch':
      return 'reading';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'editing';
    case 'Bash':
      return 'running_command';
    default:
      return 'thinking';
  }
}
