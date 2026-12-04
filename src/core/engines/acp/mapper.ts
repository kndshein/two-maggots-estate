// ACP session updates → AgentEvent. Stateful: tracks the status (so status
// events go out only on change), the reply being typed, and which tool calls
// have started and ended.

import type { AgentEvent, AgentStatus } from '../types';

const SUMMARY_MAX = 200;

/** ACP's tool kinds, as the office animates them. */
export function statusForKind(kind: unknown): AgentStatus {
  switch (kind) {
    case 'read':
    case 'search':
    case 'fetch':
      return 'reading';
    case 'edit':
    case 'delete':
    case 'move':
      return 'editing';
    case 'execute':
      return 'running_command';
    default:
      return 'thinking';
  }
}

export interface AcpToolCall {
  toolCallId?: unknown;
  /** Not in the ACP spec; Antigravity sends the tool's own name here. */
  name?: unknown;
  title?: unknown;
  kind?: unknown;
  status?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}

/** The tool's name for the chat: its own name when the agent sends one, else ACP's title. */
export function toolName(call: AcpToolCall): string {
  if (typeof call.name === 'string' && call.name) return call.name;
  if (typeof call.title === 'string' && call.title) return call.title;
  return 'tool';
}

function summarise(call: AcpToolCall): string | undefined {
  let text: string | undefined;
  if (typeof call.rawOutput === 'string') text = call.rawOutput;
  else if (Array.isArray(call.content)) {
    text = call.content
      .map((c: unknown) => {
        const inner = c && typeof c === 'object' ? (c as { content?: unknown }).content : undefined;
        return inner && typeof inner === 'object' && typeof (inner as { text?: unknown }).text === 'string'
          ? (inner as { text: string }).text
          : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (!text?.trim()) return undefined;
  const t = text.trim();
  return t.length > SUMMARY_MAX ? `${t.slice(0, SUMMARY_MAX)}…` : t;
}

export class AcpEventMapper {
  status: AgentStatus = 'starting';
  /** The reply being typed since the last tool call. */
  private block = '';
  /** The last finished block of the turn: what the turn "said". */
  private lastBlock = '';
  private started = new Set<string>();
  private ended = new Set<string>();

  setStatus(status: AgentStatus): AgentEvent[] {
    if (status === this.status) return [];
    this.status = status;
    return [{ kind: 'status', status }];
  }

  /** A new turn: forget the last one's reply. */
  beginTurn(): AgentEvent[] {
    this.block = '';
    this.lastBlock = '';
    return this.setStatus('thinking');
  }

  /** The reply typed so far, as one whole text event (the chat keeps whole ones). */
  private flush(): AgentEvent[] {
    if (!this.block) return [];
    const text = this.block;
    this.lastBlock = text;
    this.block = '';
    return [{ kind: 'assistant_text', text }];
  }

  /** Ends the turn. `text` is what it said last, for the turn's result. */
  endTurn(): { events: AgentEvent[]; text: string } {
    const events = this.flush();
    return { events, text: this.lastBlock };
  }

  /** A `session/update` notification's `update`. */
  map(update: Record<string, unknown>): AgentEvent[] {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        if (content?.type !== 'text' || typeof content.text !== 'string' || !content.text) return [];
        this.block += content.text;
        return [...this.setStatus('thinking'), { kind: 'assistant_text', text: content.text, partial: true }];
      }
      case 'agent_thought_chunk':
        return this.setStatus('thinking');
      case 'tool_call':
      case 'tool_call_update':
        return this.mapTool(update as AcpToolCall);
      default:
        // Plans, titles, usage, commands, modes: nothing the chat shows.
        return [];
    }
  }

  private mapTool(call: AcpToolCall): AgentEvent[] {
    if (typeof call.toolCallId !== 'string' || !call.toolCallId) return [];
    const id = call.toolCallId;
    const out: AgentEvent[] = [];
    if (!this.started.has(id)) {
      this.started.add(id);
      out.push(...this.flush());
      out.push(...this.setStatus(statusForKind(call.kind)));
      out.push({ kind: 'tool_start', toolUseId: id, tool: toolName(call), input: call.rawInput ?? {} });
    }
    if ((call.status === 'completed' || call.status === 'failed') && !this.ended.has(id)) {
      this.ended.add(id);
      out.push({
        kind: 'tool_end',
        toolUseId: id,
        ok: call.status === 'completed',
        summary: summarise(call),
      });
      out.push(...this.setStatus('thinking'));
    }
    return out;
  }

  /** Tool calls still open when a turn ends were cut off. */
  closeOpenTools(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const id of this.started) {
      if (this.ended.has(id)) continue;
      this.ended.add(id);
      out.push({ kind: 'tool_end', toolUseId: id, ok: false, summary: 'Stopped before it finished.' });
    }
    return out;
  }
}
