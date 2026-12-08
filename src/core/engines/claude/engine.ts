// Claude Code adapter (BUILD_SPEC section 5), built on the Agent SDK's
// streaming-input query().

import { randomUUID } from 'node:crypto';
import type {
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { buildAgentEnv } from '../../env';
import { AsyncQueue } from '../../util/async-queue';
import {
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
} from '../types';
import { resolveClaudeExecutable, runAuthStatus } from './cli';
import { parseAuthStatus } from './login';
import { ClaudeEventMapper } from './mapper';

/** The part of the SDK's Query object the adapter uses. */
export interface QueryLike extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  setPermissionMode(mode: PermissionMode): Promise<unknown>;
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
}

const HARVEST = 'mcp__claude_ai_Harvest';
const LINEAR = 'mcp__claude_ai_Linear';

/**
 * The person's claude.ai Linear and Harvest connectors: these tools run
 * without asking, so agents can look things up and update issues on their own
 * (and the majordomo log time: see connectorPermissions). Listed one by one
 * rather than the whole connector, so anything else (deleting, comments and
 * other things that notify people, money, projects, clients, timers, editing
 * entries, sharing, merging) and any tool a connector adds later still asks. The person's own deny and ask rules still
 * win. These go in each session's own settings layer: the person's settings
 * files aren't touched.
 */
export const CONNECTOR_PERMISSIONS = {
  allow: [
    ...[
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
    ].map((t) => `${HARVEST}__${t}`),
    ...[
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
      // Creating and updating issues (status, branch, the monthly upkeep ones).
      'save_issue',
    ].map((t) => `${LINEAR}__${t}`),
  ],
};

/** Only the majordomo logs time; other agents ask first, so nothing is logged twice. */
const LOG_TIME = `${HARVEST}__log_time`;

/** The connector rules for a session: `logsTime` adds Harvest's log_time (a finished entry, never a timer). */
export function connectorPermissions(logsTime: boolean): { allow: string[] } {
  return { allow: logsTime ? [...CONNECTOR_PERMISSIONS.allow, LOG_TIME] : CONNECTOR_PERMISSIONS.allow };
}

/** The name app tools are served under: the model sees them as `mcp__estate__<tool>`. */
export const APP_MCP_NAME = 'estate';

interface AppMcp {
  name: string;
  server: NonNullable<Options['mcpServers']>[string];
  allowed: string[];
}

/** Serves the app's tools from an in-process MCP server. */
async function appMcp(tools: AppTool[]): Promise<AppMcp> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const server = sdk.createSdkMcpServer({
    name: APP_MCP_NAME,
    alwaysLoad: true,
    tools: tools.map((t) =>
      sdk.tool(t.name, t.description, t.input, async (args) => {
        try {
          return { content: [{ type: 'text' as const, text: await t.run(args as Record<string, unknown>) }] };
        } catch (err) {
          return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true };
        }
      }),
    ),
  });
  return { name: APP_MCP_NAME, server, allowed: tools.map((t) => `mcp__${APP_MCP_NAME}__${t.name}`) };
}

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

  terminalCommand(opts: TerminalOptions): { file: string; args: string[] } {
    return { file: this.resolved ?? 'claude', args: opts.sessionId ? ['--resume', opts.sessionId] : [] };
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    const query = this.deps.query ?? (await sdkQuery());
    const executable = this.deps.query ? null : await this.resolveExecutable();
    return new ClaudeSession(query, opts, {
      executable,
      settingSources: this.deps.settingSources ?? ['user', 'project', 'local'],
      stopTimeoutMs: this.deps.stopTimeoutMs ?? 5_000,
      mcp: opts.appTools?.length ? await appMcp(opts.appTools) : undefined,
    });
  }
}

class ClaudeSession implements AgentSession {
  readonly sessionId: Promise<string>;
  readonly events = new AsyncQueue<AgentEvent>();

  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly abort = new AbortController();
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
    },
  ) {
    this.stopTimeoutMs = cfg.stopTimeoutMs;
    this.sessionId = new Promise<string>((resolve, reject) => {
      this.resolveSessionId = resolve;
      this.rejectSessionId = reject;
    });
    // Avoid an unhandled rejection if nobody awaits the id.
    this.sessionId.catch(() => undefined);

    const options: Options = {
      cwd: opts.cwd,
      env: buildAgentEnv(),
      abortController: this.abort,
      // Never omit this: without it Claude Code may pick the person's own
      // default mode. Until auto mode (where a classifier approves tools) is
      // built, agents ask in the UI; see BUILD_SPEC rule 5.
      permissionMode: opts.permissionMode ?? 'default',
      settingSources: cfg.settingSources,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.systemPromptAppend },
      includePartialMessages: true,
      settings: { permissions: connectorPermissions(Boolean(opts.logsTime)) },
      canUseTool: (toolName, input, { signal }) => this.askPermission(toolName, input, signal),
    };
    if (opts.model) options.model = opts.model;
    if (opts.resumeSessionId) options.resume = opts.resumeSessionId;
    if (cfg.executable) options.pathToClaudeCodeExecutable = cfg.executable;
    if (cfg.mcp) {
      options.mcpServers = { [cfg.mcp.name]: cfg.mcp.server };
      // The app's own tools only read and message other agents; they never approve anything.
      options.allowedTools = cfg.mcp.allowed;
    }

    this.events.push({ kind: 'status', status: 'starting' });
    this.query = queryFn({ prompt: this.input, options });
    this.done = this.pump();
    // Streaming input accepts messages straight away; the CLI boots on the first one.
    this.emit(this.mapper.setStatus('idle'));
  }

  private readonly stopTimeoutMs: number;

  private emit(events: AgentEvent[]): void {
    for (const ev of events) {
      if (ev.kind === 'session') this.resolveSessionId(ev.sessionId);
      this.events.push(ev);
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        this.emit(this.mapper.map(msg));
        if (this.mapper.apiKeyDetected) {
          this.input.close();
          this.abort.abort();
          break;
        }
      }
    } catch (err) {
      if (!this.abort.signal.aborted) {
        this.emit([{ kind: 'error', message: (err as Error).message }, ...this.mapper.setStatus('error')]);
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
  ): Promise<PermissionResult> {
    const requestId = randomUUID();
    const decision = this.opts.onPermission({ requestId, agentId: this.opts.agentId, tool, input });
    this.emit([
      { kind: 'permission_request', requestId, tool, input },
      ...this.mapper.setStatus('waiting_permission'),
    ]);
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
    this.emit(this.mapper.setStatus(result.behavior === 'allow' ? statusForTool(tool) : 'thinking'));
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

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.input.isClosed) return;
    await this.query.setPermissionMode(mode);
  }

  async stop(): Promise<void> {
    const busy = !['idle', 'starting', 'stopped', 'error'].includes(this.mapper.status);
    if (busy && !this.input.isClosed) {
      await this.interrupt().catch(() => undefined);
    }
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
  }
}
