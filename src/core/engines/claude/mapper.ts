// Claude wire format → AgentEvent. The only place (with engine.ts) that knows
// the Agent SDK's message shapes.

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { statusForTool, type AgentEvent, type AgentStatus, type UsageLimit } from '../types';

/** Auth sources that mean a subscription login. Anything else is refused (hard rule 1). */
const SUBSCRIPTION_KEY_SOURCES = new Set(['oauth', 'none']);

const SUMMARY_MAX = 200;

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
  /**
   * The app asked for a stop. Only used when Claude's result doesn't say why the
   * turn ended (older CLIs): a stop that arrives just after a turn finished would
   * otherwise mark the next turn as stopped.
   */
  private interrupting = false;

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
        return msg.subtype === 'init' ? this.mapInit(msg) : [];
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
    return out;
  }

  private mapStreamEvent(msg: Extract<SDKMessage, { type: 'stream_event' }>): AgentEvent[] {
    if (msg.parent_tool_use_id !== null) return [];
    const ev = msg.event;
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
      return [...this.setStatus('thinking'), { kind: 'assistant_text', text: ev.delta.text, partial: true }];
    }
    return [];
  }

  private mapAssistant(msg: Extract<SDKMessage, { type: 'assistant' }>): AgentEvent[] {
    // Subagent (Task tool) chatter stays inside the Task tool card.
    if (msg.parent_tool_use_id !== null) return [];
    const out: AgentEvent[] = [];
    for (const block of msg.message.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) out.push({ kind: 'assistant_text', text: block.text });
      } else if (block.type === 'tool_use') {
        out.push(...this.setStatus(statusForTool(block.name)));
        out.push({ kind: 'tool_start', toolUseId: block.id, tool: block.name, input: block.input });
      }
    }
    if (msg.error) out.push({ kind: 'error', message: assistantErrorText(msg.error) });
    return out;
  }

  private mapUser(msg: Extract<SDKMessage, { type: 'user' }>): AgentEvent[] {
    if (msg.parent_tool_use_id !== null) return [];
    const content = msg.message.content;
    if (typeof content === 'string') return [];
    const out: AgentEvent[] = [];
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      out.push({
        kind: 'tool_end',
        toolUseId: block.tool_use_id,
        ok: block.is_error !== true,
        summary: summarise(block.content),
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
    const out: AgentEvent[] = [];
    if (msg.session_id && msg.session_id !== this.sessionId) {
      this.sessionId = msg.session_id;
      out.push({ kind: 'session', sessionId: msg.session_id });
    }
    if (interrupted) {
      out.push({ kind: 'turn_end', result: 'interrupted' });
    } else if (msg.subtype === 'success' && !msg.is_error) {
      out.push({ kind: 'turn_end', result: 'success', text: msg.result });
    } else {
      const text = msg.subtype === 'success' ? msg.result : resultErrorText(msg.subtype);
      out.push({ kind: 'turn_end', result: 'error', text });
    }
    out.push(...this.setStatus('idle'));
    return out;
  }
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
