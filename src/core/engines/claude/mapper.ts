// Claude wire format → AgentEvent. The only place (with engine.ts) that knows
// the Agent SDK's message shapes.

import type { ModelUsage, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  statusForTool,
  type AgentEvent,
  type AgentStatus,
  type BackgroundTask,
  type ModelTokens,
  type PermissionMode,
  type TokenCounts,
  type UsageLimit,
} from '../types';

/** Auth sources that mean a subscription login. Anything else is refused (hard rule 1). */
const SUBSCRIPTION_KEY_SOURCES = new Set(['oauth', 'none']);

const SUMMARY_MAX = 200;

/** Modes that approve every tool unchecked: a session that ends up in one is stopped. */
const UNSAFE_MODES = new Set(['bypassPermissions']);

const WINDOWS: Record<string, UsageLimit['window']> = { five_hour: '5-hour', seven_day: 'weekly' };

/**
 * A subscription's usage limits, which come with every reply. `unifiedWindows`
 * (each window's share used) isn't in the SDK's types yet, so it's read with care.
 */
function usageEvent(info: unknown): AgentEvent[] {
  const windows = (info as { unifiedWindows?: unknown } | undefined)?.unifiedWindows;
  if (!windows || typeof windows !== 'object') return [];
  const limits: UsageLimit[] = [];
  for (const [key, w] of Object.entries(windows as Record<string, unknown>)) {
    const window = WINDOWS[key];
    const used = (w as { utilization?: unknown } | null)?.utilization;
    if (!window || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const resetsAt = (w as { resetsAt?: unknown }).resetsAt;
    limits.push({
      window,
      leftPercent: Math.round(Math.min(1, Math.max(0, 1 - used)) * 100),
      // The SDK gives seconds.
      ...(typeof resetsAt === 'number' ? { resetsAt: resetsAt * 1000 } : {}),
    });
  }
  return limits.length ? [{ kind: 'usage', usage: { limits } }] : [];
}

/** Background commands kept whose task hasn't been listed yet. */
const MAX_COMMANDS = 50;

/**
 * Turns SDK messages into AgentEvents. Stateful: it tracks the current status
 * (so status events are only emitted on change) and whether an interrupt is
 * pending (so the next result reads as `interrupted`).
 */
export class ClaudeEventMapper {
  status: AgentStatus = 'starting';
  sessionId: string | undefined;
  /** Set when the SDK reports an API-key login. The engine must stop the session. */
  apiKeyDetected = false;
  /** Set when Claude reports a mode that approves everything. The engine must stop the session. */
  unsafeMode = false;
  /** The permission mode the app asked for. */
  wantMode: PermissionMode = DEFAULT_PERMISSION_MODE;
  /** The mode Claude last said it runs in, so a fallback is told once, not every turn. */
  private reportedMode: string | undefined;
  /** The person approved leaving plan mode: the next mode Claude reports is the one wanted. */
  private modeChangeApproved = false;
  /** Auto mode's reasons for calls it blocked, until their results arrive. */
  private blocked = new Map<string, string>();
  /**
   * The app asked for a stop. Only used when Claude's result doesn't say why the
   * turn ended (older CLIs): a stop that arrives just after a turn finished would
   * otherwise mark the next turn as stopped.
   */
  private interrupting = false;
  /** The turn hit the plan's usage limit (an assistant message said so): it ends 'limited', not 'error'. */
  private limited = false;
  /**
   * What the session runs in the background now, per the CLI's last list. The
   * CLI sends the whole list whenever it changes, and none at startup: a new
   * process (a new mapper) starts with none.
   */
  background: BackgroundTask[] = [];
  /**
   * Background tasks listed at some point whose end hasn't been reported. The
   * CLI may drop a task from its list before its task_notification comes, so
   * the list alone can't say that notification is for background work.
   */
  private unreported = new Set<string>();
  /**
   * Shell commands the main session started in the background, by tool call,
   * and the tool call each background task came from: what a task runs, to
   * tell a server from work it waits on. Kept small: entries go once their
   * task leaves the list, and only the newest are kept of calls never listed.
   */
  private commands = new Map<string, string>();
  private taskCalls = new Map<string, string>();
  /**
   * The session was resumed: Claude Code's first result then carries the totals
   * of the turns before (when the transcript saved them), so its per-model
   * totals can't tell this turn's share.
   */
  resumed = false;
  /** The model the session runs, from its init message. */
  private model: string | undefined;
  /** Per-model totals in the last result: each result carries the process's running total. */
  private totals: Record<string, ModelUsage> | undefined;
  /** Compactions in the turn under way. */
  private compactions = 0;

  /** Returns a status event if the status changed, else nothing. */
  setStatus(status: AgentStatus): AgentEvent[] {
    if (status === this.status) return [];
    this.status = status;
    return [{ kind: 'status', status }];
  }

  markInterrupting(): void {
    this.interrupting = true;
  }

  map(msg: SDKMessage): AgentEvent[] {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') return [...this.mapInit(msg), ...this.checkMode(msg.permissionMode)];
        if (msg.subtype === 'status') return this.checkMode(msg.permissionMode);
        if (msg.subtype === 'compact_boundary') {
          this.compactions++;
          return [];
        }
        if (msg.subtype === 'permission_denied') {
          // Only the classifier's refusals: a deny rule or the mode isn't auto mode's doing.
          // A subagent's denial stays inside its Task card, like the rest of its messages.
          if (msg.decision_reason_type === 'classifier' && !msg.agent_id)
            this.blocked.set(msg.tool_use_id, msg.decision_reason || msg.message);
          return [];
        }
        if (msg.subtype === 'background_tasks_changed') {
          // Ambient tasks (watchers the CLI starts itself) aren't work the agent waits on.
          this.background = msg.tasks
            .filter((t) => !t.ambient)
            .map((t) => {
              const call = this.taskCalls.get(t.task_id);
              const command = call === undefined ? undefined : this.commands.get(call);
              return { id: t.task_id, description: t.description, ...(command ? { command } : {}) };
            });
          const live = new Set(msg.tasks.map((t) => t.task_id));
          for (const id of this.taskCalls.keys()) if (!live.has(id)) this.forgetTask(id);
          for (const t of this.background) this.unreported.add(t.id);
          return [{ kind: 'background', tasks: [...this.background] }];
        }
        if (msg.subtype === 'task_started') {
          const command = msg.tool_use_id === undefined ? undefined : this.commands.get(msg.tool_use_id);
          if (command === undefined || msg.tool_use_id === undefined) return [];
          this.taskCalls.set(msg.task_id, msg.tool_use_id);
          // A task that starts in the background is usually listed before this comes.
          const listed = this.background.find((t) => t.id === msg.task_id);
          if (!listed || listed.command) return [];
          this.background = this.background.map((t) => (t === listed ? { ...t, command } : t));
          return [{ kind: 'background', tasks: [...this.background] }];
        }
        if (msg.subtype === 'task_notification') {
          // Foreground commands and subagents report their end too: only background work counts.
          if (!this.unreported.delete(msg.task_id)) return [];
          return [{ kind: 'background_done', taskId: msg.task_id, status: msg.status, summary: msg.summary }];
        }
        return [];
      case 'stream_event':
        return this.mapStreamEvent(msg);
      case 'assistant':
        return this.mapAssistant(msg);
      case 'user':
        return this.mapUser(msg);
      case 'result':
        return this.mapResult(msg);
      case 'rate_limit_event':
        return usageEvent(msg.rate_limit_info);
      default:
        return [];
    }
  }

  private mapInit(msg: Extract<SDKMessage, { type: 'system'; subtype: 'init' }>): AgentEvent[] {
    const out: AgentEvent[] = [];
    if (!SUBSCRIPTION_KEY_SOURCES.has(msg.apiKeySource)) {
      this.apiKeyDetected = true;
      out.push({
        kind: 'error',
        message: `Claude reported an API-key login (${msg.apiKeySource}). Two Maggots Estate only runs agents on a Claude subscription, so this session was stopped.`,
      });
      out.push(...this.setStatus('error'));
      return out;
    }
    if (msg.session_id !== this.sessionId) {
      this.sessionId = msg.session_id;
      out.push({ kind: 'session', sessionId: msg.session_id });
    }
    this.model = msg.model;
    return out;
  }

  /**
   * What the turn used. `modelUsage` counts every call (subagents, compaction,
   * billed classifier calls) but as the process's running total, so this turn's
   * share is the change since the last result. Right after a resume there's no
   * last result to go by, so that turn counts the main loop's own `usage` only.
   */
  private tokens(msg: Extract<SDKMessage, { type: 'result' }>): AgentEvent[] {
    const totals = msg.modelUsage ?? {};
    let models: ModelTokens[];
    if (this.totals || !this.resumed) {
      models = Object.entries(totals).map(([model, now]) => {
        const before = this.totals?.[model];
        const turn = { model, ...countsOf(now) };
        if (!before) return turn;
        const prev = countsOf(before);
        const diff = {
          model,
          input: turn.input - prev.input,
          cacheRead: turn.cacheRead - prev.cacheRead,
          cacheWrite: turn.cacheWrite - prev.cacheWrite,
          output: turn.output - prev.output,
        };
        // A total that went down was reset (as by /clear): it counts from zero.
        return diff.input < 0 || diff.cacheRead < 0 || diff.cacheWrite < 0 || diff.output < 0 ? turn : diff;
      });
    } else {
      const u = msg.usage;
      models = [
        {
          model: this.model ?? Object.keys(totals)[0] ?? 'unknown',
          input: u?.input_tokens ?? 0,
          cacheRead: u?.cache_read_input_tokens ?? 0,
          cacheWrite: u?.cache_creation_input_tokens ?? 0,
          output: u?.output_tokens ?? 0,
        },
      ];
    }
    // A result from a crash may carry zeroed totals: the next turn still goes by the last real ones.
    if (Object.values(totals).some((t) => sum(countsOf(t)) > 0)) this.totals = totals;
    const compactions = this.compactions;
    this.compactions = 0;
    models = models.filter((m) => sum(m) > 0);
    return models.length || compactions ? [{ kind: 'tokens', models, compactions }] : [];
  }

  /** The person approved a plan, so Claude leaves plan mode: that's not a fallback. */
  expectModeChange(): void {
    this.modeChangeApproved = true;
  }

  /** The app sets the mode itself: an approved plan's pending change no longer applies. */
  setWantMode(mode: PermissionMode): void {
    this.wantMode = mode;
    this.modeChangeApproved = false;
  }

  /**
   * Says when Claude runs in another mode than the one asked for (say, auto
   * mode isn't available and it fell back to asking), and stops it if that
   * mode approves everything.
   */
  checkMode(mode: string | undefined): AgentEvent[] {
    if (!mode || mode === this.reportedMode) return [];
    this.reportedMode = mode;
    if (UNSAFE_MODES.has(mode)) {
      this.unsafeMode = true;
      return [
        {
          kind: 'error',
          message: `Claude Code switched to the "${mode}" mode, which approves every action unchecked, so this session was stopped.`,
        },
        ...this.setStatus('error'),
      ];
    }
    if (mode === this.wantMode) return [];
    if (this.modeChangeApproved && (PERMISSION_MODES as readonly string[]).includes(mode)) {
      this.modeChangeApproved = false;
      this.wantMode = mode as PermissionMode;
      // Saved as the agent's mode, so the menu and the next session agree.
      return [{ kind: 'mode', mode: this.wantMode }];
    }
    return [
      {
        kind: 'notice',
        text: `Claude Code is running in the "${mode}" mode, not the "${this.wantMode}" mode it was set to${this.wantMode === 'auto' ? ' (auto mode may not be available on this plan or model)' : ''}.`,
      },
    ];
  }

  private mapStreamEvent(msg: Extract<SDKMessage, { type: 'stream_event' }>): AgentEvent[] {
    if (msg.parent_tool_use_id !== null) return [];
    const ev = msg.event;
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
      return [...this.setStatus('thinking'), { kind: 'assistant_text', text: ev.delta.text, partial: true }];
    }
    // A turn Claude starts by itself (about finished background work) may think a
    // while before any text: its first event marks it as working.
    return this.status === 'idle' ? this.setStatus('thinking') : [];
  }

  private mapAssistant(msg: Extract<SDKMessage, { type: 'assistant' }>): AgentEvent[] {
    // Subagent (Task tool) chatter stays inside the Task tool card.
    if (msg.parent_tool_use_id !== null) return [];
    // A turn Claude starts by itself may open with this (an API error, with no
    // stream event before it): it's working, so an error here is the turn's.
    const out: AgentEvent[] = this.status === 'idle' ? this.setStatus('thinking') : [];
    for (const block of msg.message.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) out.push({ kind: 'assistant_text', text: block.text });
      } else if (block.type === 'tool_use') {
        out.push(...this.setStatus(statusForTool(block.name)));
        out.push({ kind: 'tool_start', toolUseId: block.id, tool: block.name, input: block.input });
        this.noteCommand(block.id, block.name, block.input);
      }
    }
    if (msg.error) {
      if (msg.error === 'rate_limit') this.limited = true;
      out.push({ kind: 'error', message: assistantErrorText(msg.error) });
    }
    return out;
  }

  /** A shell command run in the background: kept until its task shows up (or newer ones push it out). */
  private noteCommand(toolUseId: string, tool: string, input: unknown): void {
    if (tool !== 'Bash' && tool !== 'PowerShell') return;
    const i = input as { command?: unknown; run_in_background?: unknown } | null;
    if (!i || i.run_in_background !== true || typeof i.command !== 'string') return;
    this.commands.set(toolUseId, i.command);
    // Calls whose task never came (refused, say): the oldest go.
    for (const old of this.commands.keys()) {
      if (this.commands.size <= MAX_COMMANDS) break;
      if (![...this.taskCalls.values()].includes(old)) this.commands.delete(old);
    }
  }

  private forgetTask(taskId: string): void {
    const call = this.taskCalls.get(taskId);
    this.taskCalls.delete(taskId);
    if (call !== undefined) this.commands.delete(call);
  }

  private mapUser(msg: Extract<SDKMessage, { type: 'user' }>): AgentEvent[] {
    if (msg.parent_tool_use_id !== null) return [];
    const content = msg.message.content;
    if (typeof content === 'string') return [];
    const out: AgentEvent[] = [];
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const blocked = this.blocked.get(block.tool_use_id);
      this.blocked.delete(block.tool_use_id);
      out.push({
        kind: 'tool_end',
        toolUseId: block.tool_use_id,
        ok: block.is_error !== true,
        summary: summarise(block.content),
        ...(blocked !== undefined ? { blocked } : {}),
      });
    }
    if (out.length > 0) out.push(...this.setStatus('thinking'));
    return out;
  }

  private mapResult(msg: Extract<SDKMessage, { type: 'result' }>): AgentEvent[] {
    // Claude says itself whether the turn was cut short.
    const reason = msg.terminal_reason;
    const interrupted = reason ? reason.startsWith('aborted') : this.interrupting;
    this.interrupting = false;
    const limited = this.limited;
    this.limited = false;
    const out: AgentEvent[] = [];
    if (msg.session_id && msg.session_id !== this.sessionId) {
      this.sessionId = msg.session_id;
      out.push({ kind: 'session', sessionId: msg.session_id });
    }
    out.push(...this.tokens(msg));
    if (interrupted) {
      // Background work outlives an interrupt; the app stops it task by task (AgentManager.interrupt).
      out.push({ kind: 'turn_end', result: 'interrupted' });
    } else if (msg.subtype === 'success' && !msg.is_error) {
      out.push({
        kind: 'turn_end',
        result: 'success',
        text: msg.result,
        ...(this.background.length ? { background: [...this.background] } : {}),
      });
    } else {
      const text = msg.subtype === 'success' ? msg.result : resultErrorText(msg.subtype);
      out.push({ kind: 'turn_end', result: limited ? 'limited' : 'error', text });
    }
    out.push(...this.setStatus('idle'));
    return out;
  }
}

function countsOf(u: ModelUsage): TokenCounts {
  return {
    input: u.inputTokens,
    cacheRead: u.cacheReadInputTokens,
    cacheWrite: u.cacheCreationInputTokens,
    output: u.outputTokens,
  };
}

function sum(t: TokenCounts): number {
  return t.input + t.cacheRead + t.cacheWrite + t.output;
}

function summarise(content: unknown): string | undefined {
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((c: unknown) =>
        c && typeof c === 'object' && 'text' in c && typeof c.text === 'string' ? c.text : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  if (!text) return undefined;
  const trimmed = text.trim();
  return trimmed.length > SUMMARY_MAX ? `${trimmed.slice(0, SUMMARY_MAX)}…` : trimmed;
}

function resultErrorText(subtype: string): string {
  switch (subtype) {
    case 'error_max_turns':
      return 'Stopped: reached the maximum number of turns.';
    case 'error_max_budget_usd':
      return 'Stopped: reached the budget limit.';
    default:
      return 'The turn ended with an error.';
  }
}

function assistantErrorText(error: string): string {
  switch (error) {
    case 'authentication_failed':
      return 'Claude could not authenticate. Run `claude` in a terminal and log in again.';
    case 'rate_limit':
      return 'Hit a usage limit on your Claude plan. Try again later.';
    case 'billing_error':
      return 'Claude reported a billing problem with your account.';
    default:
      return `Claude reported an error: ${error}`;
  }
}
