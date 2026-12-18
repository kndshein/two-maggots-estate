// Claude Code adapter (BUILD_SPEC section 5), built on the Agent SDK's
// streaming-input query().

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
  HookCallbackMatcher,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
  SettingSource,
  Settings,
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import type { HarvestEntry } from '../../../shared/agent-events';
import { askedQuestions } from '../../../shared/questions';
import type { EffortLevel } from '../../../shared/settings';
import { buildAgentEnv } from '../../env';
import { AsyncQueue } from '../../util/async-queue';
import { killTree } from '../../util/kill-tree';
import {
  descendants,
  leftoversText,
  servingTasks,
  startedWhileRunning,
  stopLeftovers,
  STOP_IT_YOURSELF,
  systemProcesses,
  type ProcessInfo,
  type KillTree,
  type ProcessScanner,
} from '../../util/processes';
import {
  addAbout,
  DEFAULT_PERMISSION_MODE,
  statusForTool,
  type AgentEvent,
  type AgentSession,
  type AppTool,
  type EngineInfo,
  type LoginStatus,
  type PermissionDecision,
  type PermissionMode,
  type StartOptions,
  type TerminalOptions,
  type ToolAbout,
} from '../types';
import { resolveClaudeExecutable, runAuthStatus } from './cli';
import { entryUpdate, harvestEntries } from './harvest-entries';
import { parseAuthStatus } from './login';
import { ClaudeEventMapper } from './mapper';

/** The part of the SDK's Query object the adapter uses. */
export interface QueryLike extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  stopTask(taskId: string): Promise<void>;
  /** Resolves with the mode now in effect (`{ mode }`), where the CLI says. */
  setPermissionMode(mode: PermissionMode): Promise<{ mode?: string } | undefined | void>;
  setMcpPermissionModeOverride(serverName: string, mode: 'default' | 'auto' | null): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: { effortLevel?: EffortLevel | null }): Promise<void>;
  close(): void;
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export interface ClaudeEngineDeps {
  /** Defaults to the Agent SDK's query(). Tests pass a recorded/fake transport. */
  query?: QueryFn;
  resolveExecutable?: () => Promise<string | null>;
  authStatus?: (executable: string) => Promise<string>;
  /** Which Claude settings files apply. Default: user, project and local. */
  settingSources?: SettingSource[];
  /** How long stop() waits for a graceful exit before aborting. */
  stopTimeoutMs?: number;
  /** Lists processes, to stop what a session leaves running. Default: the system's. */
  processes?: ProcessScanner;
  /** Starts the Claude Code CLI. Default: child_process.spawn, as the SDK does. */
  spawn?: (o: SpawnOptions) => SpawnedProcess & { pid?: number };
  /** How long background work's processes get to end after it stops, before they're stopped. */
  leftoverGraceMs?: number;
  /** Ends a process tree. Default: killTree. */
  kill?: KillTree;
}

const HARVEST = 'mcp__claude_ai_Harvest';
const LINEAR = 'mcp__claude_ai_Linear';

/** The person's claude.ai connectors, by their MCP server names. */
const LINEAR_SERVER = 'claude.ai Linear';
const HARVEST_SERVER = 'claude.ai Harvest';

/**
 * The claude.ai connectors (by their MCP server names) whose tools never go
 * to auto mode's classifier: they run as in the ask-first mode, so only the
 * allow list below runs without asking. Set per session (see ClaudeSession),
 * for the connectors it has (connectorSettings).
 */
export function askFirstServers(harvest: boolean): string[] {
  return harvest ? [LINEAR_SERVER, HARVEST_SERVER] : [LINEAR_SERVER];
}

/** Those connectors' tools, which ask the person (not the majordomo) when not on the allow list. */
const CONNECTOR_TOOL = /^mcp__claude_ai_(Linear|Harvest)__/;

/**
 * Fields Claude Code sends with a prompt at runtime that the SDK's public
 * types leave out (see the SDK's can_use_tool mapping and `requires_user_interaction`).
 */
interface PromptDetails {
  matchedAskRule?: unknown;
  askRuleSource?: unknown;
  decisionReasonType?: unknown;
  requiresUserInteraction?: unknown;
}

/** Why only the person may answer this prompt (never the majordomo), if so. */
export function personOnly(tool: string, details: PromptDetails): string | undefined {
  // The session's own settings only allow, so an ask rule is always the person's.
  if (details.matchedAskRule || details.askRuleSource || details.decisionReasonType === 'rule') {
    return 'one of your own ask rules makes it ask you';
  }
  // The prompt is the person's answer (a question), or Claude Code says no automatic approval may answer it.
  if (details.requiresUserInteraction === true) return 'it needs your own answer';
  if (CONNECTOR_TOOL.test(tool)) return 'Linear and Harvest actions outside the short list ask you';
  return undefined;
}

/**
 * The person's claude.ai Linear and Harvest connectors: these tools run
 * without asking, so agents can look things up, and the majordomo (the only
 * one with Harvest) update issues, comment and attach files, log time and
 * update time entries (HEADS_UP: each write but issue updates and new
 * entries is told to the person). Listed one by one rather than the whole
 * connector, so anything else the majordomo tries (deleting, money,
 * projects, clients, documents, timers, sharing, merging), and any tool a
 * connector adds later, asks the person, even in auto mode
 * (askFirstServers); for agents, Linear's writes are refused instead
 * (LINEAR_WRITES). The person's own deny and ask rules still win. These go
 * in each session's own settings layer: the person's settings files aren't
 * touched.
 */
const HARVEST_ALLOW = [
  'get_account_settings',
  'get_expense',
  'get_invoice',
  'get_project_budget',
  'get_running_timer',
  'get_time_report',
  'list_clients',
  'list_expense_categories',
  'list_expenses',
  'list_invoices',
  'list_project_assignments',
  'list_projects',
  'list_tasks',
  'list_time_entries',
  'list_users',
  'search_help_center',
  // A finished entry, never a timer: Harvest runs one timer at a time, the person's.
  'log_time',
].map((t) => `${HARVEST}__${t}`);

/** Linear's reads: they run without asking, for every session. */
const LINEAR_READ = [
  'extract_images',
  'get_attachment',
  'get_diff',
  'get_diff_threads',
  'get_document',
  'get_initiative',
  'get_issue',
  'get_issue_status',
  'get_milestone',
  'get_project',
  'get_release',
  'get_release_note',
  'get_status_updates',
  'get_team',
  'get_template',
  'get_user',
  'get_workspace',
  'list_comments',
  'list_cycles',
  'list_diffs',
  'list_documents',
  'list_initiatives',
  'list_issue_labels',
  'list_issue_statuses',
  'list_issues',
  'list_milestones',
  'list_project_labels',
  'list_projects',
  'list_teams',
  'list_templates',
  'list_users',
  'search_documentation',
  'whoami',
].map((t) => `${LINEAR}__${t}`);

/** Harvest's time entry update: its heads-up says the hours before and after (HeadsUpLog). */
export const HARVEST_UPDATE = `${HARVEST}__update_time_entry`;

/**
 * Linear and Harvest writes the majordomo makes without asking, each told to
 * the person as it's made (headsUpHook). Named one by one, never by a pattern:
 * none deletes, unshares or retires anything (save_comment can rewrite a
 * comment, as save_issue can a description, and update_time_entry an entry:
 * its heads-up gives the hours before and after, the date if it moved, and
 * the other fields it set), and one a connector adds later asks the person
 * until it's named here. Harvest's delete_time_entry always asks: Harvest
 * can't undo it.
 */
export const HEADS_UP: readonly string[] = [
  ...['save_comment', 'create_attachment', 'create_attachment_from_upload'].map((t) => `${LINEAR}__${t}`),
  HARVEST_UPDATE,
];

/**
 * The majordomo's: creating and updating issues (status, branch, the monthly
 * upkeep ones), and the uploads its attachments (HEADS_UP) use, which change
 * nothing in Linear by themselves.
 */
const LINEAR_ALLOW = [
  ...LINEAR_READ,
  `${LINEAR}__save_issue`,
  `${LINEAR}__prepare_attachment_upload`,
  `${LINEAR}__prepare_file_upload`,
];

/**
 * Linear's writes as the connector has them now, refused outright for agents:
 * changes to issues go through the majordomo, so there's one voice and no
 * duplicate issues, and a refusal (unlike a prompt only the person may answer)
 * never stalls an unattended run. One it adds later is refused by
 * `workerLinearWrite` instead.
 */
const LINEAR_WRITES = [
  'create_attachment',
  'create_attachment_from_upload',
  'create_initiative_label',
  'create_issue_label',
  'delete_attachment',
  'delete_comment',
  'delete_diff_comment',
  'delete_home_resource',
  'delete_review_criterion',
  'delete_status_update',
  'mark_notification',
  'merge_diff',
  'prepare_attachment_upload',
  'prepare_file_upload',
  'request_linear_review',
  'resolve_diff_thread',
  'restore_initiative_label',
  'restore_issue_label',
  'restore_project_label',
  'retire_initiative_label',
  'retire_issue_label',
  'retire_project_label',
  'save_comment',
  'save_diff_comment',
  'save_document',
  'save_home_pin',
  'save_home_section',
  'save_initiative',
  'save_initiative_label',
  'save_issue',
  'save_issue_label',
  'save_milestone',
  'save_project',
  'save_project_label',
  'save_release',
  'save_release_note',
  'save_review_criterion',
  'save_status_update',
  'share_document',
  'share_issue',
  'submit_diff_review',
  'unshare_document',
  'unshare_issue',
  'update_diff',
  'update_diff_finding',
].map((t) => `${LINEAR}__${t}`);

/** What an agent is told when it tries a Linear write. */
export const WORKER_LINEAR_WRITE =
  "Agents don't change anything in Linear: say what should change (a status, a comment, a new issue) in your report, and the majordomo does it.";

/**
 * Whether this is a Linear tool an agent (not the majordomo) may not use: any
 * but the reads, so a write the connector adds later is refused too rather
 * than asking the person.
 */
export function workerLinearWrite(tool: string, majordomo: boolean): boolean {
  return !majordomo && tool.startsWith(`${LINEAR}__`) && !LINEAR_READ.includes(tool);
}

/**
 * The connector settings for a session. Only the majordomo (`harvest`) has
 * Harvest, so time is logged once; other sessions don't load it at all, so
 * its tools and instructions cost them nothing. Only the majordomo writes to
 * Linear: agents read it, and every write is refused for them.
 */
export function connectorSettings(harvest: boolean): Pick<Settings, 'permissions' | 'deniedMcpServers'> {
  return harvest
    ? { permissions: { allow: [...LINEAR_ALLOW, ...HARVEST_ALLOW, ...HEADS_UP] } }
    : {
        permissions: { allow: LINEAR_READ, deny: LINEAR_WRITES },
        deniedMcpServers: [{ serverName: HARVEST_SERVER }],
      };
}

/**
 * Tokens at which a session compacts its conversation. Claude Code compacts
 * near the model's window, and on a 1M-token model that's so far off sessions
 * grew past 500K, re-reading it all (from cache) every call.
 */
export const AUTO_COMPACT_WINDOW = 200_000;

/** The name app tools are served under: the model sees them as `mcp__estate__<tool>`. */
export const APP_MCP_NAME = 'estate';

/** An app tool's name as the model calls it, and as its tool_start event carries it. */
export function appToolName(name: string): string {
  return `mcp__${APP_MCP_NAME}__${name}`;
}

/**
 * For a session that tells the person through an app tool (tellsPerson): a
 * turn that ends after one with no text has said what it had to, and its
 * turns aren't silent. Without this Claude Code, seeing no text, sends the
 * model back for more (a second message, saying it again) and, after
 * a while of such turns, nudges it to keep the person updated.
 */
export function tellsPersonEnv(tools: AppTool[] | undefined): Record<string, string> {
  const names = (tools ?? []).filter((t) => t.tellsPerson).map((t) => appToolName(t.name));
  return names.length
    ? { CLAUDE_CODE_TERMINAL_MCP_TOOLS: names.join(','), CLAUDE_CODE_SILENT_TURN_REMINDER: '0' }
    : {};
}

interface AppMcp {
  name: string;
  server: NonNullable<Options['mcpServers']>[string];
  allowed: string[];
  /** What each call noted (ToolCall.about), by tool_use id, until its tool_end takes it. */
  abouts: Map<string, ToolAbout>;
}

/** Serves the app's tools from an in-process MCP server. */
async function appMcp(tools: AppTool[]): Promise<AppMcp> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const abouts = new Map<string, ToolAbout>();
  const server = sdk.createSdkMcpServer({
    name: APP_MCP_NAME,
    alwaysLoad: true,
    tools: tools.map((t) =>
      sdk.tool(t.name, t.description, t.input, async (args, extra) => {
        // The CLI passes the call's tool_use id, which the mapper's tool_end carries too.
        const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
          'claudecode/toolUseId'
        ];
        const call = {
          ...(typeof id === 'string' ? { toolUseId: id } : {}),
          about: (ids: ToolAbout) => {
            if (typeof id !== 'string') return;
            const into = abouts.get(id) ?? {};
            addAbout(into, ids);
            abouts.set(id, into);
          },
        };
        try {
          return {
            content: [{ type: 'text' as const, text: await t.run(args as Record<string, unknown>, call) }],
          };
        } catch (err) {
          return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true };
        }
      }),
    ),
  });
  return {
    name: APP_MCP_NAME,
    server,
    allowed: tools.filter((t) => !t.ask).map((t) => appToolName(t.name)),
    abouts,
  };
}

/** For the app's quick one-off asks (quickReply): the cheapest model that does them well. */
export const QUICK_MODEL = 'haiku';
/** A quick ask that takes longer than this has gone wrong. */
const QUICK_TIMEOUT_MS = 60_000;

async function sdkQuery(): Promise<QueryFn> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  return (params) => sdk.query(params);
}

export class ClaudeEngine implements EngineInfo {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';
  // `claude auth status` doesn't tell the limits; they come with agents' replies (mapper.ts).
  readonly usageNote = 'Usage updates when a Claude agent replies; Recheck checks the sign-in.';
  readonly capabilities = {
    structuredChat: true,
    permissionRequests: true,
    interrupt: true,
    resume: true,
    mcpTools: true,
    linear: true,
  };

  private executable: Promise<string | null> | undefined;
  /** The resolved CLI path once known, so the terminal runs the same claude as chat. */
  private resolved: string | null = null;

  constructor(private readonly deps: ClaudeEngineDeps = {}) {}

  private resolveExecutable(): Promise<string | null> {
    this.executable ??= (this.deps.resolveExecutable ?? resolveClaudeExecutable)().then((exe) => {
      this.resolved = exe;
      return exe;
    });
    return this.executable;
  }

  async checkLogin(): Promise<LoginStatus> {
    const exe = await this.resolveExecutable();
    if (!exe) {
      return {
        ok: false,
        detail: 'Claude Code CLI not found on PATH. Install it, run `claude` once and log in.',
      };
    }
    try {
      return parseAuthStatus(await (this.deps.authStatus ?? runAuthStatus)(exe));
    } catch (err) {
      return { ok: false, detail: `Could not run \`claude auth status\`: ${(err as Error).message}` };
    }
  }

  terminalCommand(opts: TerminalOptions): { file: string; args: string[]; env: Record<string, string> } {
    // The agent's own mode: without it the CLI would start in the person's default.
    const args = ['--permission-mode', opts.permissionMode ?? DEFAULT_PERMISSION_MODE];
    for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
    if (opts.sessionId) args.push('--resume', opts.sessionId);
    return { file: this.resolved ?? 'claude', args, env: addDirsEnv(opts.addDirs) };
  }

  /**
   * One reply from a small model, with no tools, no settings files and nothing
   * saved: for the app's own small asks (standby names, NamePool). Runs on the
   * person's login like the agents (buildAgentEnv), never API billing; the
   * caller checks that login is a subscription first, as for agents.
   * `signal` stops it.
   */
  async quickReply(prompt: string, system: string, signal?: AbortSignal): Promise<string> {
    const query = this.deps.query ?? (await sdkQuery());
    const executable = this.deps.query ? null : await this.resolveExecutable();
    if (!this.deps.query && !executable) throw new Error('the Claude Code CLI isn’t installed');
    const abort = new AbortController();
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      abort.abort();
    }, QUICK_TIMEOUT_MS);
    timer.unref?.();
    const stop = () => abort.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    const options: Options = {
      model: QUICK_MODEL,
      systemPrompt: system,
      tools: [],
      maxTurns: 1,
      persistSession: false,
      settingSources: [],
      env: buildAgentEnv(),
      abortController: abort,
      spawnClaudeCodeProcess: this.deps.spawn ?? spawnCli,
    };
    if (executable) options.pathToClaudeCodeExecutable = executable;
    async function* ask(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null };
    }
    try {
      for await (const m of query({ prompt: ask(), options })) {
        if (m.type !== 'result') continue;
        if (m.subtype === 'success' && !m.is_error) return m.result;
        throw new Error(`the model couldn’t answer (${m.subtype === 'success' ? m.result : m.subtype})`);
      }
      throw new Error('the model ended without answering');
    } catch (err) {
      if (late) throw new Error(`the model took over ${QUICK_TIMEOUT_MS / 1000} seconds`, { cause: err });
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // Ends the CLI if it's still running.
      abort.abort();
    }
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    const query = this.deps.query ?? (await sdkQuery());
    const executable = this.deps.query ? null : await this.resolveExecutable();
    return new ClaudeSession(query, opts, {
      executable,
      settingSources: this.deps.settingSources ?? ['user', 'project', 'local'],
      stopTimeoutMs: this.deps.stopTimeoutMs ?? 5_000,
      mcp: opts.appTools?.length ? await appMcp(opts.appTools) : undefined,
      processes: this.deps.processes ?? systemProcesses,
      spawn: this.deps.spawn ?? spawnCli,
      leftoverGraceMs: this.deps.leftoverGraceMs ?? 1_000,
      kill: this.deps.kill,
    });
  }
}

/**
 * Claude Code reads CLAUDE.md files only under cwd unless told to: an attached
 * repo's own instructions apply to the agent's work in it too.
 */
function addDirsEnv(addDirs: string[] | undefined): Record<string, string> {
  return addDirs?.length ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : {};
}

/** As the SDK's own local spawn, which a custom one replaces. */
function spawnCli(o: SpawnOptions): SpawnedProcess & { pid?: number } {
  return spawn(o.command, o.args, {
    cwd: o.cwd,
    env: o.env,
    signal: o.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** How much of the CLI's stderr is kept, to say why it failed. */
const STDERR_TAIL = 4_000;

/** Refuses shell commands the guard says no to, telling the model why. */
function shellGuardHook(guard: (command: string) => string | null): HookCallbackMatcher {
  return {
    matcher: 'Bash|PowerShell',
    hooks: [
      async (input) => {
        if (input.hook_event_name !== 'PreToolUse') return {};
        const command = (input.tool_input as { command?: unknown } | null)?.command;
        const reason = typeof command === 'string' ? guard(command) : null;
        if (!reason) return {};
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        };
      },
    ],
  };
}

/**
 * A session's HEADS_UP writes, as the person hears of them, and the Harvest
 * time entries its Harvest calls' results showed. An entry's hours before an
 * update come from those: the update's own result gives the entry as it is
 * after, and neither the app nor a hook can ask Harvest (only the connector,
 * inside Claude Code, can). The majordomo reads an entry before it changes it
 * (to check it isn't invoiced, as its instructions say), so that read is the
 * one used; an entry it didn't read in this session, or whose read couldn't
 * be made out, has no hours before.
 */
export class HeadsUpLog {
  private readonly seen = new Map<string, HarvestEntry>();

  /** The heads-up for a call that went through, if it's one of HEADS_UP. */
  after(tool: string, input: unknown, result: unknown): AgentEvent | undefined {
    const shown = tool.startsWith(`${HARVEST}__`) ? harvestEntries(result) : [];
    if (tool === HARVEST_UPDATE) return this.update(tool, input, shown);
    for (const e of shown) this.seen.set(e.id, e);
    return HEADS_UP.includes(tool) ? { kind: 'heads_up', tool, input } : undefined;
  }

  /**
   * The entry after: as the result shows it, else what the call set; a field
   * neither gives isn't known, never taken as unchanged. So an entry whose
   * after isn't fully known is forgotten, rather than its next update going
   * from a stale before.
   */
  private update(tool: string, input: unknown, shown: HarvestEntry[]): AgentEvent {
    const set = entryUpdate(input);
    const id = set.id ?? (shown.length === 1 ? shown[0]!.id : undefined);
    const before = id ? this.seen.get(id) : undefined;
    const now = shown.find((e) => e.id === id);
    const after: Partial<HarvestEntry> = now ?? {
      ...(set.hours !== undefined ? { hours: set.hours } : {}),
      ...(set.date ? { date: set.date } : {}),
    };
    for (const e of shown) this.seen.set(e.id, e);
    if (id && !now) {
      const known = before && after.hours !== undefined && after.date && !set.others.includes('notes');
      if (known) this.seen.set(id, { ...before, ...after });
      else this.seen.delete(id);
    }
    return {
      kind: 'heads_up',
      tool,
      input,
      entry: { ...(id ? { id } : {}), ...(before ? { before } : {}), after, others: set.others },
    };
  }
}

/**
 * Tells of each HEADS_UP write that went through (PostToolUse fires only
 * then), whoever in the session made it: the session itself or a subagent at
 * any depth, in the foreground or the background; and notes every Harvest
 * call's entries (HeadsUpLog). A hook, not the message stream: Claude Code
 * sends only its direct subagents' calls there, not those of subagents they
 * start (forwardNestedSubagentToolCalls, which isn't in the SDK's Options),
 * while it runs hooks for every call.
 */
function headsUpHook(emit: (ev: AgentEvent) => void): HookCallbackMatcher {
  const log = new HeadsUpLog();
  return {
    matcher: [...HEADS_UP.filter((t) => !t.startsWith(`${HARVEST}__`)), `${HARVEST}__.*`].join('|'),
    hooks: [
      async (input) => {
        if (input.hook_event_name !== 'PostToolUse') return {};
        const event = log.after(input.tool_name, input.tool_input, input.tool_response);
        if (event) emit(event);
        return {};
      },
    ],
  };
}

/**
 * Keeps a turn going when the check gives a reason, the model told why. Never
 * once the session is stopping, or the hook's call was cancelled.
 */
function stopCheckHook(
  check: (lastText?: string) => string | undefined,
  stopping: () => boolean,
): HookCallbackMatcher {
  return {
    hooks: [
      async (input, _id, { signal }) => {
        if (input.hook_event_name !== 'Stop' || stopping() || signal.aborted) return {};
        const reason = check(input.last_assistant_message);
        return reason ? { decision: 'block', reason } : {};
      },
    ],
  };
}

class ClaudeSession implements AgentSession {
  readonly sessionId: Promise<string>;
  readonly events = new AsyncQueue<AgentEvent>();

  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly abort = new AbortController();
  /** stop() was called: a turn ending now ends as it is. */
  private ending = false;
  private readonly mapper = new ClaudeEventMapper();
  private readonly query: QueryLike;
  private readonly done: Promise<void>;
  private resolveSessionId!: (id: string) => void;
  private rejectSessionId!: (err: Error) => void;

  constructor(
    queryFn: QueryFn,
    private readonly opts: StartOptions,
    cfg: {
      executable: string | null;
      settingSources: SettingSource[];
      stopTimeoutMs: number;
      mcp?: AppMcp;
      processes: ProcessScanner;
      spawn: (o: SpawnOptions) => SpawnedProcess & { pid?: number };
      leftoverGraceMs: number;
      kill?: KillTree;
    },
  ) {
    this.stopTimeoutMs = cfg.stopTimeoutMs;
    this.processes = cfg.processes;
    this.leftoverGraceMs = cfg.leftoverGraceMs;
    this.abouts = cfg.mcp?.abouts;
    this.kill = cfg.kill ?? killTree;
    this.mapper.wantMode = opts.permissionMode ?? DEFAULT_PERMISSION_MODE;
    this.mapper.resumed = Boolean(opts.resumeSessionId);
    this.sessionId = new Promise<string>((resolve, reject) => {
      this.resolveSessionId = resolve;
      this.rejectSessionId = reject;
    });
    // Avoid an unhandled rejection if nobody awaits the id.
    this.sessionId.catch(() => undefined);

    const options: Options = {
      cwd: opts.cwd,
      env: buildAgentEnv(process.env, { ...addDirsEnv(opts.addDirs), ...tellsPersonEnv(opts.appTools) }),
      abortController: this.abort,
      // Never omit this: without it Claude Code would pick the person's own
      // default mode. The mapper checks the CLI really runs in it.
      permissionMode: this.mapper.wantMode,
      settingSources: cfg.settingSources,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.systemPromptAppend },
      includePartialMessages: true,
      settings: {
        ...connectorSettings(Boolean(opts.harvest)),
        autoCompactWindow: AUTO_COMPACT_WINDOW,
      },
      canUseTool: async (toolName, input, ctx) =>
        workerLinearWrite(toolName, Boolean(opts.harvest))
          ? { behavior: 'deny', message: WORKER_LINEAR_WRITE }
          : this.askPermission(toolName, input, ctx.signal, {
              title: ctx.title,
              reason: ctx.decisionReason,
              personOnly: personOnly(toolName, ctx),
            }),
      // Its own spawn, to know the CLI's pid: what it starts is stopped with it (stop()).
      spawnClaudeCodeProcess: (o) => {
        const from = Date.now();
        const child = cfg.spawn(o);
        if (child.pid !== undefined) {
          const cli: { pid: number; from: number; endedAt?: number } = { pid: child.pid, from };
          this.cli = cli;
          child.on('exit', () => {
            cli.endedAt ??= Date.now();
          });
        }
        const stderr = (child as { stderr?: NodeJS.ReadableStream | null }).stderr;
        stderr?.setEncoding?.('utf8');
        stderr?.on('data', (d: string) => {
          this.stderrTail = (this.stderrTail + d).slice(-STDERR_TAIL);
        });
        return child;
      },
    };
    if (opts.shellGuard) options.hooks = { PreToolUse: [shellGuardHook(opts.shellGuard)] };
    // Only the majordomo's writes go through: an agent's are refused.
    if (opts.harvest)
      options.hooks = { ...options.hooks, PostToolUse: [headsUpHook((ev) => this.emit([ev]))] };
    if (opts.onStop)
      options.hooks = {
        ...options.hooks,
        Stop: [stopCheckHook(opts.onStop, () => this.ending || this.abort.signal.aborted)],
      };
    if (opts.addDirs?.length) options.additionalDirectories = opts.addDirs;
    if (opts.model) options.model = opts.model;
    if (opts.effort) options.effort = opts.effort;
    if (opts.resumeSessionId) options.resume = opts.resumeSessionId;
    if (cfg.executable) options.pathToClaudeCodeExecutable = cfg.executable;
    if (cfg.mcp) {
      options.mcpServers = { [cfg.mcp.name]: cfg.mcp.server };
      // The app's own tools only read and message other agents; they never approve anything.
      options.allowedTools = cfg.mcp.allowed;
    }

    this.events.push({ kind: 'status', status: 'starting' });
    this.query = queryFn({ prompt: this.input, options });
    // Before any message: the CLI keeps it until those servers connect.
    this.connectorsAskFirst = Promise.all(
      askFirstServers(Boolean(opts.harvest)).map((name) =>
        this.query.setMcpPermissionModeOverride(name, 'default'),
      ),
    ).then(() => undefined);
    // Without it the classifier could approve any connector action (Linear, and Harvest for the majordomo): stop, and say why.
    this.connectorsAskFirst.catch((err: Error) => {
      // Already stopping (or ended another way): that's not this failure's doing.
      if (this.abort.signal.aborted || this.input.isClosed) return;
      this.emit([
        {
          kind: 'error',
          message: `Claude Code couldn't be set to ask before ${opts.harvest ? 'Linear and Harvest' : 'Linear'} actions (${err.message}), so this session was stopped. Update Claude Code.`,
        },
        ...this.mapper.setStatus('error'),
      ]);
      this.input.close();
      this.abort.abort();
    });
    this.done = this.pump();
    // Streaming input accepts messages straight away; the CLI boots on the first one.
    this.emit(this.mapper.setStatus('idle'));
  }

  private readonly stopTimeoutMs: number;
  private readonly processes: ProcessScanner;
  private readonly leftoverGraceMs: number;
  /** What the app's tool calls noted (AppMcp.abouts), for their tool_end. */
  private readonly abouts?: Map<string, ToolAbout>;
  private readonly kill: KillTree;
  /**
   * The Claude Code CLI's process, once started: its pid, when it was started
   * and, once it has, when it ended (epoch ms). Until Node sees it end, its pid
   * can't be given to another process.
   */
  private cli: { pid: number; from: number; endedAt?: number } | undefined;
  /** The end of what the CLI wrote to stderr: with a custom spawn, the SDK's errors leave it out. */
  private stderrTail = '';
  /** Linear and Harvest tools outside the allow list ask the person, not the classifier. */
  private readonly connectorsAskFirst: Promise<void>;

  private emit(events: AgentEvent[]): void {
    for (let ev of events) {
      if (ev.kind === 'session') this.resolveSessionId(ev.sessionId);
      const about = ev.kind === 'tool_end' ? this.abouts?.get(ev.toolUseId) : undefined;
      if (ev.kind === 'tool_end' && about) {
        this.abouts?.delete(ev.toolUseId);
        ev = { ...ev, about };
      }
      // A call cut off (an interrupt) can note ids after its tool_end went by: none will take them now.
      if (ev.kind === 'turn_end') this.abouts?.clear();
      this.events.push(ev);
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        this.emit(this.mapper.map(msg));
        if (this.mapper.apiKeyDetected || this.mapper.unsafeMode) {
          this.input.close();
          this.abort.abort();
          break;
        }
      }
    } catch (err) {
      if (!this.abort.signal.aborted) {
        const tail = this.stderrTail.trim();
        const message = tail ? `${(err as Error).message}\n${tail}` : (err as Error).message;
        this.emit([{ kind: 'error', message }, ...this.mapper.setStatus('error')]);
      }
    } finally {
      this.input.close();
      this.rejectSessionId(new Error('Session ended before Claude reported a session id'));
      if (this.mapper.status !== 'error') this.emit(this.mapper.setStatus('stopped'));
      this.events.close();
    }
  }

  private async askPermission(
    tool: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    about: { title?: string; reason?: string; personOnly?: string },
  ): Promise<PermissionResult> {
    const requestId = randomUUID();
    const questions = askedQuestions(tool, input);
    const request = {
      requestId,
      tool,
      input,
      ...(about.title ? { title: about.title } : {}),
      ...(about.reason ? { reason: about.reason } : {}),
      // Leaving plan mode is how Claude asks to go ahead with its plan.
      ...(tool === 'ExitPlanMode' ? { plan: true } : {}),
      ...(about.personOnly ? { personOnly: about.personOnly } : {}),
      ...(questions ? { questions } : {}),
    };
    const decision = this.opts.onPermission({ ...request, agentId: this.opts.agentId });
    this.emit([{ kind: 'permission_request', ...request }, ...this.mapper.setStatus('waiting_permission')]);
    const cancelled = new Promise<PermissionDecision>((resolve) => {
      if (signal.aborted) resolve({ behavior: 'deny', message: 'Cancelled' });
      signal.addEventListener('abort', () => resolve({ behavior: 'deny', message: 'Cancelled' }), {
        once: true,
      });
    });
    let result: PermissionDecision;
    try {
      result = await Promise.race([decision, cancelled]);
    } catch (err) {
      result = { behavior: 'deny', message: `Permission check failed: ${(err as Error).message}` };
    }
    // Claude stopped waiting on it: it can't be answered any more.
    if (signal.aborted) this.emit([{ kind: 'permission_cancelled', requestId }]);
    this.emit(this.mapper.setStatus(result.behavior === 'allow' ? statusForTool(tool) : 'thinking'));
    // An approved plan leaves plan mode: the mode Claude moves to is the person's choice.
    if (request.plan && result.behavior === 'allow' && !signal.aborted) this.mapper.expectModeChange();
    if (result.behavior === 'allow') {
      const updated = result.updatedInput;
      return {
        behavior: 'allow',
        updatedInput: updated && typeof updated === 'object' ? (updated as Record<string, unknown>) : input,
      };
    }
    return { behavior: 'deny', message: result.message };
  }

  async send(text: string): Promise<void> {
    if (this.input.isClosed) throw new Error('This session has ended');
    // Nothing goes out before Linear and Harvest ask first; if they can't, the session has ended.
    await this.connectorsAskFirst.catch(() => undefined);
    if (this.input.isClosed) throw new Error('This session has ended');
    this.input.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    });
    if (this.mapper.status === 'idle') this.emit(this.mapper.setStatus('thinking'));
  }

  async interrupt(): Promise<void> {
    if (this.input.isClosed) return;
    this.mapper.markInterrupting();
    await this.query.interrupt();
  }

  /**
   * An interrupt between turns leaves background work running, so each task
   * is stopped by name. Stopping a task ends its shell, not always what the
   * shell started (a dev server's node), so whatever ran under the CLI before
   * and outlives it is stopped too; the CLI's own children (its MCP servers)
   * carry on.
   */
  async stopBackground(): Promise<void> {
    if (this.input.isClosed || this.mapper.background.length === 0) return;
    const before = await this.tree(false);
    await Promise.all(this.mapper.background.map((t) => this.query.stopTask(t.id).catch(() => undefined)));
    await this.stopLeft(before, 'after its background work was stopped', {
      graceMs: this.leftoverGraceMs,
      keepUnder: this.cli?.pid,
    });
  }

  async serving(): Promise<Map<string, number>> {
    const pid = this.cli?.endedAt === undefined ? this.cli?.pid : undefined;
    const { background, holding } = this.mapper;
    const tasks = [...background, ...background.flatMap((t) => t.waitsOn ?? []), ...holding].filter(
      (t) => t.command,
    );
    if (pid === undefined || !tasks.length || this.input.isClosed) return new Map();
    const [list, listening] = await Promise.all([this.processes.list(), this.processes.listening()]);
    // The CLI itself runs: without it, the scan failed.
    if (!list.some((p) => p.pid === pid)) throw new Error('Could not see the processes of the session.');
    return servingTasks(tasks, pid, list, listening);
  }

  /**
   * What runs under the CLI (and the CLI itself, if asked and it still runs);
   * nothing if its pid isn't known.
   */
  private async tree(withCli: boolean): Promise<ProcessInfo[]> {
    const cli = this.cli;
    if (!cli) return [];
    try {
      const list = await this.processes.list();
      const { pid, from, endedAt } = cli;
      // Ended, before or during the scan: its pid may be another process's by now.
      if (endedAt !== undefined) return startedWhileRunning(pid, from, endedAt, list);
      const self = withCli ? list.filter((p) => p.pid === pid) : [];
      return [...self, ...descendants(pid, list)];
    } catch {
      return [];
    }
  }

  /** Gives `before` a moment to end on its own, then stops what's left and says so. */
  private async stopLeft(
    before: ProcessInfo[],
    when: string,
    o: { graceMs: number; keepUnder?: number },
  ): Promise<void> {
    if (before.length === 0) return;
    if (o.graceMs > 0) await new Promise((r) => setTimeout(r, o.graceMs));
    try {
      const text = leftoversText(
        await stopLeftovers(this.processes, before, { keepUnder: o.keepUnder, kill: this.kill }),
        when,
        STOP_IT_YOURSELF,
      );
      if (text) this.opts.onLeftovers?.(text);
    } catch (err) {
      this.opts.onLeftovers?.(`Couldn't check for processes left running ${when}: ${(err as Error).message}`);
    }
  }

  /** Unset goes back to Claude Code's default model, and the model's default effort. */
  async configure(c: { model?: string; effort?: EffortLevel }): Promise<void> {
    if (this.input.isClosed) return;
    await this.query.setModel(c.model);
    await this.query.applyFlagSettings({ effortLevel: c.effort ?? null });
  }

  /** Mode switches run one at a time, so each knows the mode it leaves. */
  private modeSwitch: Promise<unknown> = Promise.resolve();

  /** Throws if Claude refuses the mode, or ends up in another one. */
  setPermissionMode(mode: PermissionMode): Promise<void> {
    const next = this.modeSwitch.then(() => this.switchMode(mode));
    this.modeSwitch = next.catch(() => undefined);
    return next;
  }

  private async switchMode(mode: PermissionMode): Promise<void> {
    if (this.input.isClosed) return;
    const before = this.mapper.wantMode;
    // Set first: the CLI may report the change before its answer arrives.
    this.mapper.setWantMode(mode);
    let now: string | undefined;
    try {
      now = (await this.query.setPermissionMode(mode))?.mode;
    } catch (err) {
      this.mapper.wantMode = before;
      throw new Error(`Claude Code refused the "${mode}" mode: ${(err as Error).message}`, { cause: err });
    }
    if (now && now !== mode) {
      this.mapper.wantMode = before;
      throw new Error(`Claude Code stayed in the "${now}" mode instead of switching to "${mode}".`);
    }
  }

  async stop(): Promise<void> {
    this.ending = true;
    const busy = !['idle', 'starting', 'stopped', 'error'].includes(this.mapper.status);
    // What runs under it, taken while the interrupt goes (the CLI stays until its input closes).
    const [before] = await Promise.all([
      this.tree(true),
      busy && !this.input.isClosed ? this.interrupt().catch(() => undefined) : undefined,
    ]);
    this.input.close();
    const timedOut = await Promise.race([
      this.done.then(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(true), this.stopTimeoutMs).unref?.()),
    ]);
    if (timedOut) {
      this.abort.abort();
      this.query.close();
      await this.done;
    }
    // Ending the CLI doesn't end what it started (on Windows above all), nor,
    // if it hung, the CLI: whichever of them still runs is stopped, tree and all.
    await this.stopLeft(before, 'after its session ended', { graceMs: 0 });
  }
}
