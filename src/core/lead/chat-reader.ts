// What the majordomo's read_chat returns (ME-132): a page of an agent's chat,
// one message whole, or the messages in one or every chat that hold some text.
// Read-only. Chats run to megabytes and grow, so a read loads rows a batch at
// a time from the newest, until it has a page (a search can still go through
// many rows to find few matches), and what it returns is bounded by entries and
// by characters.

import type { ChatMessage } from '../../shared/models';
import type { MessageRepo } from '../db';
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
/** Rows a read loads at first, and a search at a time, until it has a page. */
export const BATCH = 200;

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

/** Where the messages come from. */
export type ChatStore = Pick<MessageRepo, 'get' | 'newest' | 'latest'>;

export interface Chat {
  agent: { id: string; name: string };
  room: string;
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

/** The chat's message `id`, or an error naming the chat. */
function messageIn(store: ChatStore, chat: Chat, id: string): ChatMessage {
  const m = store.get(id);
  if (!m || m.agentId !== chat.agent.id) throw new Error(`No message ${id} in ${chat.agent.name}'s chat.`);
  return m;
}

/**
 * The chat's latest entries (before `before`, a message id, to page back), oldest
 * first. `older` is the cursor for the page before it, or null at the start.
 */
export function chatPage(
  store: ChatStore,
  chat: Chat,
  opts: { before?: string; limit?: number; tools?: boolean },
): { entries: ShownEntry[]; older: string | null } {
  const limit = limitOf(opts.limit);
  const tools = opts.tools ? 'each' : 'fold';
  if (opts.before) messageIn(store, chat, opts.before);
  // Only rows before the cursor are loaded, so a cursor from a page of single
  // tool calls that falls inside a run folds just the calls before it.
  let rows: ChatMessage[] = [];
  let entries: ChatEntry[];
  // Each batch twice the last: all loaded rows are formatted again each time,
  // and doubling keeps that in proportion to the rows a long run of tool calls needs.
  for (let n = BATCH; ; n *= 2) {
    const batch = store.newest({ agentId: chat.agent.id, before: rows[0]?.id ?? opts.before, limit: n });
    rows = [...batch.reverse(), ...rows];
    entries = chatEntries(rows, { ...chat.labels, tools });
    if (batch.length < n) break;
    // The oldest entry may be a run of tool calls that goes on further back.
    // One more than the page holds shows whether there's an older page.
    if (entries.length > limit + 1) {
      entries = entries.slice(1);
      break;
    }
  }
  const latest = store.latest(chat.agent.id, 'said');
  const newestFirst = entries
    .map((e) => shown(e, cut(e.text, e.id === latest?.id ? LATEST_MAX : OLDER_MAX, e.id)))
    .reverse();
  const { taken, more } = take(newestFirst, limit, size);
  const older = more ? (taken.at(-1)?.id ?? null) : null;
  return { entries: taken.reverse(), older };
}

/** One message whole (up to MESSAGE_MAX); a tool call with its input. */
export function readMessage(store: ChatStore, chat: Chat, id: string): ShownEntry {
  const m = messageIn(store, chat, id);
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
  return shown(e, clip(e.text, MESSAGE_MAX));
}

/** Up to OLDER_MAX characters of `text` around where `query` (lower case) is in it. */
function around(text: string, query: string): string {
  if (text.length <= OLDER_MAX) return text;
  const at = Math.max(0, text.toLowerCase().indexOf(query));
  const start = Math.max(0, Math.min(at - OLDER_MAX / 2, text.length - OLDER_MAX));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + OLDER_MAX)}${start + OLDER_MAX < text.length ? '…' : ''}`;
}

/**
 * What a row's stored JSON must hold to be worth formatting: each word of the
 * query, split at paths' slashes too, since a tool line joins the tool's name
 * and input and shows paths with forward slashes. Split also at letters whose
 * case only JavaScript folds (SQLite's LIKE folds ASCII only), so `café` finds
 * `CAFÉ`. With nothing left, every row is formatted.
 */
function storedFragments(query: string): string[] {
  const words = [...query]
    .map((c) => (c > '\x7f' && c.toLowerCase() !== c.toUpperCase() ? ' ' : c))
    .join('')
    .split(/[\s/\\]+/)
    .filter(Boolean);
  return [...new Set(words)];
}

/**
 * The entries that hold `query` (any case, tool calls one by one) in the chats
 * given, newest first: in one chat, or every chat with `every`. `before` is the
 * `older` cursor of the previous page.
 */
export function searchChats(
  store: ChatStore,
  chats: Chat[],
  query: string,
  opts: { before?: string; limit?: number; every: boolean },
): { matches: ShownEntry[]; older: string | null } {
  const q = query.trim();
  if (!q) throw new Error('Give some text to search for.');
  const lower = q.toLowerCase();
  const fragments = storedFragments(q);
  const limit = limitOf(opts.limit);
  if (!opts.every && chats.length !== 1) throw new Error('Search one chat, or every chat with every.');
  const one = opts.every ? undefined : chats[0]?.agent.id;
  const byAgent = new Map(chats.map((c) => [c.agent.id, c]));
  if (opts.before) {
    const m = store.get(opts.before);
    if (!m || !byAgent.has(m.agentId))
      throw new Error('Page back with the older cursor the last search gave.');
  }
  const found: ShownEntry[] = [];
  let cursor = opts.before;
  // One more than the page holds shows whether there's an older page.
  while (found.length <= limit) {
    // The stored JSON narrows the rows loaded; the text shown decides, so a
    // match only in a tool's hidden input or a JSON key doesn't count. Not who
    // said it either: an agent's name would match all its replies.
    const batch = store.newest({ agentId: one, text: fragments, before: cursor, limit: BATCH });
    for (const m of batch) {
      const chat = byAgent.get(m.agentId);
      const [e] = chat ? chatEntries([m], { ...chat.labels, tools: 'each' }) : [];
      if (!chat || !e?.text.toLowerCase().includes(lower)) continue;
      found.push({
        ...shown(e, around(e.text, lower)),
        ...(opts.every ? { agent: chat.agent.name, agentId: chat.agent.id, room: chat.room } : {}),
      });
    }
    if (batch.length < BATCH) break;
    cursor = batch.at(-1)?.id;
  }
  const { taken, more } = take(found, limit, size);
  return { matches: taken, older: more ? (taken.at(-1)?.id ?? null) : null };
}
