// The adapter contract (BUILD_SPEC section 4). Engine-agnostic: nothing in
// here knows a vendor's wire format. Every engine (Claude now, Codex and
// Antigravity in phase 6) implements EngineInfo.

import type { ZodRawShape } from 'zod';
import type { EffortLevel } from '../../shared/settings';
import type {
  AgentEvent,
  AgentStatus,
  BackgroundTask,
  EngineId,
  EngineUsage,
  ModelTokens,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  TokenCounts,
  ToolAbout,
  TurnResult,
  UsageLimit,
} from '../../shared/agent-events';

export { addAbout, DEFAULT_PERMISSION_MODE, PERMISSION_MODES } from '../../shared/agent-events';

export type {
  AgentEvent,
  AgentStatus,
  BackgroundTask,
  EngineId,
  EngineUsage,
  ModelTokens,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  TokenCounts,
  ToolAbout,
  TurnResult,
  UsageLimit,
};

/** `detail` says what's wrong when not ok; the plan and limits, when known, are shown alongside. */
export interface LoginStatus extends EngineUsage {
  ok: boolean;
  detail: string;
  /** Tells accounts apart (an opaque hash, never the email itself), when the CLI says who's signed in. */
  account?: string;
  /** Not ok because no one (or no subscription account) is signed in, rather than a check that failed. */
  signedOut?: boolean;
}

export interface EngineInfo {
  id: EngineId;
  displayName: string;
  /** Checks the CLI is installed and logged in with a subscription account. */
  checkLogin(): Promise<LoginStatus>;
  /**
   * Where its usage limits come from, for the status bar's tooltip: engines
   * differ in whether Recheck (checkLogin) brings them.
   */
  usageNote: string;
  capabilities: {
    structuredChat: boolean; // false => terminal-only
    permissionRequests: boolean;
    interrupt: boolean;
    resume: boolean;
    mcpTools: boolean; // can be the lead / receive app MCP tools
    /** Reads Linear itself (the person's connector); without it, an agent has only the issue its task carries. */
    linear: boolean;
  };
  /**
   * Command + args to open the real TUI in a PTY, resuming a session if given,
   * and any environment variables it needs on top of the agents' own.
   */
  terminalCommand(opts: TerminalOptions): { file: string; args: string[]; env?: Record<string, string> };
  /** Why the terminal can't open now, if it can't. Checked before chat hands its session over. */
  terminalBlocked?(): string | undefined;
  start(opts: StartOptions): Promise<AgentSession>;
}

export interface TerminalOptions {
  cwd: string;
  /** Folders it works in besides cwd: a workspace agent's worktrees of attached repos. */
  addDirs?: string[];
  sessionId?: string;
  /** The agent's model and permission mode, for engines whose TUI would otherwise use the person's own defaults. */
  model?: string;
  permissionMode?: PermissionMode;
}

export interface StartOptions {
  agentId: string;
  cwd: string; // room folder or the agent's worktree
  /** Folders it works in besides cwd: a workspace agent's worktrees of attached repos. */
  addDirs?: string[];
  model?: string;
  /** How hard it thinks, for engines that take it. Unset: the model's default. */
  effort?: EffortLevel;
  resumeSessionId?: string;
  /** How it asks before using tools. Default: DEFAULT_PERMISSION_MODE (auto). */
  permissionMode?: PermissionMode;
  systemPromptAppend?: string; // e.g. agent name/role
  /** When resuming: added to the system prompt if the engine has to start a fresh session instead. */
  recapIfFresh?: string;
  /** It has the person's Harvest connector (the majordomo, which logs time); other agents don't. */
  harvest?: boolean;
  /**
   * App-provided tools (the majordomo's, and a worker's dev_server). Engines
   * with `mcpTools` expose them to the model, allowed without asking unless
   * the tool says `ask`.
   */
  appTools?: AppTool[];
  /**
   * Checked before each shell command (Bash, PowerShell) the model runs: a
   * reason refuses it, and the model is told why. For engines with `mcpTools`.
   */
  shellGuard?: (command: string) => string | null;
  /**
   * Checked as each turn would end, with the reply's last text (it may not
   * have come as an event yet): a reason keeps the turn going, the model told
   * that reason; nothing ends it. The caller limits how often it sends one
   * back. Not called when the session is stopping. For engines with `mcpTools`.
   */
  onStop?: (lastText?: string) => string | undefined;
  /**
   * Told about processes its session left behind (as its background work or
   * the session itself stopped) that the engine then stopped, or couldn't.
   */
  onLeftovers?: (text: string) => void;
  onPermission: (req: PermissionRequest) => Promise<PermissionDecision>;
}

/** One call of an app tool, as the tool sees it. */
export interface ToolCall {
  /** Notes agents or rooms the call acts on, by id: saved with the call (tool_end's `about`), even if it then fails. */
  about(ids: ToolAbout): void;
  /** The call's tool_use id, which its tool_start carries too, where the engine passes it. */
  toolUseId?: string;
}

/** A tool the app gives an agent, described without any engine's wire format. */
export interface AppTool {
  name: string;
  description: string;
  input: ZodRawShape;
  /** Returns text for the model. A thrown error goes back to the model as a failed call. */
  run(args: Record<string, unknown>, call: ToolCall): Promise<string>;
  /** Asks like any other tool (by the agent's mode) instead of running without asking. */
  ask?: boolean;
  /**
   * A call is a message to the person, which the tool saves itself (tell_papa):
   * the call gets no card of its own, and a turn that ends after it with no
   * text has said what it had to.
   */
  tellsPerson?: boolean;
}

export interface AgentSession {
  readonly sessionId: Promise<string>; // resolves once the engine reports it
  events: AsyncIterable<AgentEvent>; // normalised stream, ends when the session ends
  send(text: string): Promise<void>; // works mid-task (steering)
  interrupt(): Promise<void>;
  /** Changes how it asks before using tools, mid-session. */
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** Changes its model and effort mid-session (unset: the defaults), for engines that can. */
  configure?(c: { model?: string; effort?: EffortLevel }): Promise<void>;
  stop(): Promise<void>; // graceful, then kill after timeout
  /** Stops the work it runs in the background, for engines that run any. */
  stopBackground?(): Promise<void>;
  /**
   * Which of its background tasks, and the commands holding its turn, are
   * servers (listening on a port), by id: nobody waits on those to end. Each
   * with the earliest it can have started listening (epoch ms). Fails if it can't tell.
   */
  serving?(): Promise<Map<string, number>>;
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
