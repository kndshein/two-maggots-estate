// What the majordomo's read_chat returns (ME-132): a page of an agent's chat,
// one message whole, or the messages in one or every chat that hold some text.
// Read-only, from the stored transcripts (each read loads them afresh): chats
// run to a megabyte, so a page is bounded by entries and by characters.

import type { ChatMessage } from '../../shared/models';
import { chatEntries, clip, toolLine, type ChatEntry, type EntryOptions } from '../agents/chat-text';

/** The chat's latest message: often the long answer asked about. */
export const LATEST_MAX = 6_000;
export const OLDER_MAX = 2_000;
/** All the entries one read returns, together. */
export const READ_MAX = 16_000;
/** One message read whole. */
export const MESSAGE_MAX = 40_000;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export interface ShownEntry {
  id: string;
  at: string;
  kind: ChatEntry['kind'];
  who?: string;
  text: string;
  /** Whose chat it's in, for a search of every chat. */
  agent?: string;
  agentId?: string;
  room?: string;
}

export interface Chat {
  agent: { id: string; name: string };
  room: string;
  messages: ChatMessage[];
  /** How its entries are labelled (the agent's own name for its replies, say). */
  labels: Omit<EntryOptions, 'tools'>;
}

function cut(text: string, max: number, id: string): string {
  return text.length > max
    ? `${clip(text, max)} [cut at ${max} of ${text.length} characters: read_chat with message: "${id}" for all of it]`
    : text;
}

function shown(e: ChatEntry, text: string): ShownEntry {
  return { id: e.id, at: new Date(e.at).toISOString(), kind: e.kind, ...(e.who ? { who: e.who } : {}), text };
}

/** Takes entries newest first, up to `limit` and READ_MAX characters (always at least one). */
function take<T>(newestFirst: T[], limit: number, size: (x: T) => number): { taken: T[]; more: boolean } {
  const taken: T[] = [];
  let total = 0;
  for (const x of newestFirst) {
    const n = size(x);
    if (taken.length >= limit || (taken.length && total + n > READ_MAX)) break;
    taken.push(x);
    total += n;
  }
  return { taken, more: taken.length < newestFirst.length };
}

const size = (e: ShownEntry) => JSON.stringify(e).length;

function limitOf(limit: number | undefined): number {
  return Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
}

/**
 * The chat's latest entries (before `before`, a message id, to page back), oldest
 * first. `older` is the cursor for the page before it, or null at the start.
 */
export function chatPage(
  chat: Chat,
  opts: { before?: string; limit?: number; tools?: boolean },
): { entries: ShownEntry[]; older: string | null } {
  const tools = opts.tools ? 'each' : 'fold';
  let shownUpTo = chat.messages;
  if (opts.before) {
    const at = chat.messages.findIndex((m) => m.id === opts.before);
    if (at < 0) throw new Error(`No message ${opts.before} in ${chat.agent.name}'s chat.`);
    // Cut before folding: a cursor from a page of single tool calls can fall inside a run.
    shownUpTo = chat.messages.slice(0, at);
  }
  const entries = chatEntries(shownUpTo, { ...chat.labels, tools });
  const latest = chat.messages.findLast((m) => m.body.type === 'user' || m.body.type === 'assistant');
  const newestFirst = entries
    .map((e) => shown(e, cut(e.text, e.id === latest?.id ? LATEST_MAX : OLDER_MAX, e.id)))
    .reverse();
  const { taken, more } = take(newestFirst, limitOf(opts.limit), size);
  const older = more ? (taken.at(-1)?.id ?? null) : null;
  return { entries: taken.reverse(), older };
}

/** One message whole (up to MESSAGE_MAX); a tool call with its input. */
export function readMessage(chat: Chat, id: string): ShownEntry {
  const index = chat.messages.findIndex((m) => m.id === id);
  const m = chat.messages[index];
  if (!m) throw new Error(`No message ${id} in ${chat.agent.name}'s chat.`);
  if (m.body.type === 'tool') {
    const text = `${toolLine(m.body)}\nInput: ${JSON.stringify(m.body.input, null, 2)}`;
    return {
      id,
      at: new Date(m.createdAt).toISOString(),
      kind: 'tools',
      text: clip(text, MESSAGE_MAX),
    };
  }
  const [e] = chatEntries([m], { ...chat.labels, tools: 'none' });
  if (!e) return { id, at: new Date(m.createdAt).toISOString(), kind: 'turn', text: 'The turn ended.' };
  return shown({ ...e, index }, clip(e.text, MESSAGE_MAX));
}

/** Up to OLDER_MAX characters of `text` around where `query` (lower case) is in it. */
function around(text: string, query: string): string {
  if (text.length <= OLDER_MAX) return text;
  const at = Math.max(0, text.toLowerCase().indexOf(query));
  const start = Math.max(0, Math.min(at - OLDER_MAX / 2, text.length - OLDER_MAX));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + OLDER_MAX)}${start + OLDER_MAX < text.length ? '…' : ''}`;
}

/**
 * The entries that hold `query` (any case, tool calls one by one) in the chats
 * given, newest first. `before` is the `older` cursor of the previous page.
 */
export function searchChats(
  chats: Chat[],
  query: string,
  opts: { before?: string; limit?: number; every: boolean },
): { matches: ShownEntry[]; older: string | null } {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error('Give some text to search for.');
  const found = chats.flatMap((chat, order) =>
    chatEntries(chat.messages, { ...chat.labels, tools: 'each' })
      // Not who said it: an agent's name would match all its replies, crowding out the text sought.
      .filter((e) => e.text.toLowerCase().includes(q))
      .map((e) => ({ e, chat, order })),
  );
  // Newest first; ties in a fixed order, so a page's cursor is in the same place next time.
  found.sort((a, b) => b.e.at - a.e.at || a.order - b.order || b.e.index - a.e.index);
  let rest = found;
  if (opts.before) {
    const at = found.findIndex((f) => f.e.id === opts.before);
    if (at < 0) throw new Error('Page back with the older cursor the last search gave.');
    rest = found.slice(at + 1);
  }
  const newestFirst = rest.map(({ e, chat }) => ({
    ...shown(e, around(e.text, q)),
    ...(opts.every ? { agent: chat.agent.name, agentId: chat.agent.id, room: chat.room } : {}),
  }));
  const { taken, more } = take(newestFirst, limitOf(opts.limit), size);
  return { matches: taken, older: more ? (taken.at(-1)?.id ?? null) : null };
}
