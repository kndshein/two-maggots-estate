// An agent's chat as text, from its stored transcript: the recap a fresh
// session starts with, and the majordomo's read_chat (ME-132). Both engines
// store the same message shapes, so nothing here depends on the engine.

import type { Repos } from '../db';
import type { TurnResult } from '../../shared/agent-events';
import type { ChatMessage, MessageBody } from '../../shared/models';
import { noteText } from '../../shared/notes';
import { toolTarget } from '../../shared/tool-input';

export const PERSON = 'The person';

/** How a turn that didn't succeed ended, after "The turn". */
const TURN_ENDED: Record<Exclude<TurnResult, 'success'>, string> = {
  error: 'failed',
  interrupted: 'was interrupted',
  limited: 'stopped at the usage limit',
};

export interface ChatEntry {
  /** Its message's id (a folded run's first): what read_chat pages back from and reads whole. */
  id: string;
  at: number;
  /** `said`: a message (the person's or another sender's) or the agent's reply. `tools`: tool calls. */
  kind: 'said' | 'note' | 'error' | 'turn' | 'tools';
  /** Who said it, for `said`. */
  who?: string;
  text: string;
}

type UserBody = Extract<MessageBody, { type: 'user' }>;
type ToolBody = Extract<MessageBody, { type: 'tool' }>;

export interface EntryOptions {
  /** What the agent's own replies are labelled with. */
  self: string;
  /** Tool calls: left out, folded into one entry per run between other messages, or one entry each. */
  tools: 'none' | 'fold' | 'each';
  /** Who a message from someone other than the person is from; the stored `from` by default. */
  sender?: (body: UserBody & { from: string }) => string;
  /** A room's name, for the agent's replies about one (tell_papa); undefined once it's gone. */
  roomName?: (roomId: string) => string | undefined;
  /** What the majordomo's question asked that the person's message answers, if it does. */
  question?: (m: ChatMessage) => string | undefined;
}

/** What the majordomo's question (open or closed) asked that the message answers, if it does. */
export function answeredQuestion(
  repos: Pick<Repos, 'asks' | 'threadLinks'>,
  messageId: string,
): string | undefined {
  const askId = repos.threadLinks.of(messageId).find((l) => l.role === 'answers')?.askId;
  const ask = askId ? repos.asks.get(askId) : undefined;
  return ask?.kind === 'question' ? ask.question : undefined;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One tool call: "Bash npm test (failed): <its result, as summarised when it ended>". */
export function toolLine(b: ToolBody): string {
  const target = toolTarget(b.tool, b.input);
  const state =
    b.blocked !== undefined
      ? ` (blocked: ${b.blocked})`
      : b.ok === false
        ? ' (failed)'
        : b.endedAt === undefined
          ? ' (not finished)'
          : '';
  return `${b.tool}${target ? ` ${target}` : ''}${state}${b.summary ? `: ${b.summary}` : ''}`;
}

/** A run of tool calls in a line: "Ran 14 tools: Bash ×8 (2 failed), Read ×4, Edit ×2". */
function foldedLine(run: ToolBody[]): string {
  if (run.length === 1 && run[0]) return toolLine(run[0]);
  const counts = new Map<string, { n: number; failed: number; blocked: number; open: number }>();
  for (const b of run) {
    const c = counts.get(b.tool) ?? { n: 0, failed: 0, blocked: 0, open: 0 };
    c.n++;
    if (b.blocked !== undefined) c.blocked++;
    else if (b.ok === false) c.failed++;
    else if (b.endedAt === undefined) c.open++;
    counts.set(b.tool, c);
  }
  const parts = [...counts].map(([tool, c]) => {
    const notes = [
      c.failed && `${c.failed} failed`,
      c.blocked && `${c.blocked} blocked`,
      c.open && `${c.open} not finished`,
    ].filter(Boolean);
    return `${tool} ×${c.n}${notes.length ? ` (${notes.join(', ')})` : ''}`;
  });
  return `Ran ${run.length} tools: ${parts.join(', ')}`;
}

export function chatEntries(messages: ChatMessage[], opts: EntryOptions): ChatEntry[] {
  const out: ChatEntry[] = [];
  let run: { first: ChatMessage; bodies: ToolBody[] } | undefined;
  const endRun = () => {
    if (!run) return;
    out.push({
      id: run.first.id,
      at: run.first.createdAt,
      kind: 'tools',
      text: foldedLine(run.bodies),
    });
    run = undefined;
  };
  for (const m of messages) {
    const b = m.body;
    if (b.type === 'tool') {
      if (opts.tools === 'none') continue;
      if (opts.tools === 'each') {
        out.push({ id: m.id, at: m.createdAt, kind: 'tools', text: toolLine(b) });
        continue;
      }
      run ??= { first: m, bodies: [] };
      run.bodies.push(b);
      continue;
    }
    // Anything else ends a run, shown or not: a turn's end splits two turns' tools.
    endRun();
    const entry = { id: m.id, at: m.createdAt };
    switch (b.type) {
      case 'user': {
        const q = b.from ? undefined : opts.question?.(m);
        const who = b.from
          ? (opts.sender?.({ ...b, from: b.from }) ?? b.from)
          : q
            ? `${PERSON} (answering "${clip(q, 200)}" from Needs-you)`
            : PERSON;
        out.push({ ...entry, kind: 'said', who, text: b.text });
        break;
      }
      case 'assistant': {
        const room = b.roomId ? opts.roomName?.(b.roomId) : undefined;
        out.push({
          ...entry,
          kind: 'said',
          who: room ? `${opts.self} (about ${room})` : opts.self,
          text: b.text,
        });
        break;
      }
      case 'note':
        out.push({ ...entry, kind: 'note', text: b.link ? `${noteText(b)} (${b.link.url})` : noteText(b) });
        break;
      case 'error':
        out.push({ ...entry, kind: 'error', text: b.message });
        break;
      case 'turn_end':
        // A turn that ended as it should says nothing the replies don't.
        if (b.result === 'success') break;
        out.push({
          ...entry,
          kind: 'turn',
          text: `The turn ${TURN_ENDED[b.result]}${b.text ? `: ${b.text}` : '.'}`,
        });
        break;
    }
  }
  endRun();
  return out;
}
