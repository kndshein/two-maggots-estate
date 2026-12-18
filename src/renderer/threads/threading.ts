// How the majordomo's chat reads threads (ME-224): which thread each message is
// in, for a header where a run of its answers about one thread starts, and which
// agents' reports are folded as details under a message of its, so they never
// show again beside it.

import { APP_SENDER, type ChatMessage } from '../../shared/models';
import {
  answerOf,
  type Ask,
  type MessageThreads,
  type ThreadEntry,
  type ThreadHistory,
  type ThreadSummary,
} from '../../shared/threads';
import type { ThreadSaid } from '../../shared/replied';

/** The majordomo's chat placed in threads, by message id. */
export type ChatThreading = Readonly<Record<string, MessageThreads>>;

/** Applies changed links: a message with none any more drops out. */
export function withLinks(threading: ChatThreading, links: readonly MessageThreads[]): ChatThreading {
  const next = { ...threading };
  for (const l of links) {
    if (l.threadIds.length === 0 && !l.under) delete next[l.messageId];
    else next[l.messageId] = l;
  }
  return next;
}

/**
 * The messages to draw, and the reports folded under each. A report is folded
 * only under a message that's in the chat: one under a message that's gone
 * still shows on its own, so it isn't lost.
 *
 * It runs again on every new message and links change; arrays that come out
 * the same as last time are last time's, so the memoised messages (and what's
 * worked out from `listed`) don't render again for nothing.
 */
export function foldDetails(
  messages: readonly ChatMessage[],
  threading: ChatThreading,
): { listed: readonly ChatMessage[]; details: Map<string, ChatMessage[]> } {
  const ids = new Set(messages.map((m) => m.id));
  const details = new Map<string, ChatMessage[]>();
  const listed: ChatMessage[] = [];
  for (const m of messages) {
    const under = threading[m.id]?.under;
    if (under && ids.has(under)) details.set(under, [...(details.get(under) ?? []), m]);
    else listed.push(m);
  }
  for (const host of listed) {
    const folded = details.get(host.id);
    if (!folded) continue;
    const had = foldedUnder.get(host);
    if (had && sameItems(had, folded)) details.set(host.id, had);
    else foldedUnder.set(host, folded);
  }
  if (!details.size) return { listed: messages, details };
  // By the chat's first message, which stays as it grows: a report that just
  // folded leaves `listed` as it was, though `messages` is new.
  const chat = messages[0]!;
  const had = listedIn.get(chat);
  if (had && sameItems(had, listed)) return { listed: had, details };
  listedIn.set(chat, listed);
  return { listed, details };
}

// Keyed by the messages themselves, so a chat closed (or a message replaced) lets them go.
const foldedUnder = new WeakMap<ChatMessage, ChatMessage[]>();
const listedIn = new WeakMap<ChatMessage, ChatMessage[]>();

const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Where a header goes: on the majordomo's message that starts a run about one
 * thread, and on the first drawn, so the top of the chat always says what it's
 * about. The person's message ends a run.
 */
export function threadHeaders(drawn: readonly ChatMessage[], threading: ChatThreading): Map<string, string> {
  const headers = new Map<string, string>();
  let current: string | null = null;
  for (const m of drawn) {
    if (m.body.type === 'user' && !m.body.from) current = null;
    if (m.body.type !== 'assistant') continue;
    const thread = threading[m.id]?.threadIds[0] ?? null;
    if (thread && thread !== current) headers.set(m.id, thread);
    current = thread;
  }
  return headers;
}

/** The chat's messages as the replied rule reads them; those in no thread are left out. */
export function chatSaid(messages: readonly ChatMessage[], threading: ChatThreading): ThreadSaid[] {
  return messages.flatMap((message) => {
    const t = threading[message.id];
    return t && t.role !== 'details'
      ? [{ message, role: t.role, askIds: t.askIds, threadIds: t.threadIds }]
      : [];
  });
}

/** Every open ask, by id. */
export const openAsks = (threads: readonly ThreadSummary[]): Map<string, Ask> =>
  new Map(threads.flatMap((s) => s.asks.map((a) => [a.id, a] as const)));

/** What the majordomo's message asks the person that's still open and waiting on them (an `asks` or `updates` link). */
export const personAsksOf = (t: MessageThreads | undefined, open: ReadonlyMap<string, Ask>): Ask[] =>
  t?.role === 'asks' || t?.role === 'updates'
    ? t.askIds.flatMap((id) => {
        const a = open.get(id);
        return a?.waitsOn === 'papa' ? [a] : [];
      })
    : [];

/** The majordomo's message asks the person something still open (personAsksOf). */
export const asksPerson = (t: MessageThreads | undefined, open: ReadonlyMap<string, Ask>): boolean =>
  personAsksOf(t, open).length > 0;

/**
 * The asks a chat shows at its bottom, to answer there. An agent's own questions and notices, and
 * its prompts once late (live ones show as the chat's own prompts). The majordomo's chat also has
 * the app's (a plan to choose, queued work to start) and every agent's it has put to the person (a
 * message of its asked it): all it waits on the person for. Crew offers stay in Needs-you and the
 * room's crew thread: they're about a room, not the conversation.
 */
export function chatWaiting(asks: Iterable<Ask>, agentId: string, isLead: boolean): Ask[] {
  return [...asks].filter((a) => {
    if (a.waitsOn !== 'papa' || a.kind === 'crew') return false;
    if (a.agentId === agentId) return a.kind !== 'permission' || Boolean(a.late);
    return isLead && (a.agentId === APP_SENDER || a.messageId !== undefined);
  });
}

/**
 * Whether an ask takes an answer in words, as the chat's box can give it: a question, or a prompt
 * that's gone (its form of questions aside, which wants an answer per question).
 */
export const answersInWords = (a: Ask): boolean =>
  a.kind === 'question' || (a.kind === 'permission' && Boolean(a.late) && !a.questions?.length);

/** Drawn above the chat's paged window: a message waiting on the person, or a run of those not drawn. */
export type PinnedRow =
  | { kind: 'message'; message: ChatMessage }
  /** `from`: the first of them, which keys it. */
  | { kind: 'gap'; count: number; from: string };

export interface Pinned {
  /** In order, a gap before each message that isn't right after the one before, and after the last. */
  rows: readonly PinnedRow[];
  /** The messages', for a jump to one to scroll to it rather than draw every message after it. */
  ids: ReadonlySet<string>;
}

export const NONE_PINNED: Pinned = { rows: [], ids: new Set() };

/**
 * The majordomo's messages still asking the person something from before its paged window
 * (`start`, the first of `listed` drawn), with the gaps between them: drawn anyway, so what waits
 * on the person never pages out of sight, however long ago it was asked.
 */
export function pinnedBefore(
  listed: readonly ChatMessage[],
  start: number,
  threading: ChatThreading,
  open: ReadonlyMap<string, Ask>,
): Pinned {
  const rows: PinnedRow[] = [];
  const ids = new Set<string>();
  let gapFrom = 0;
  const gap = (to: number) => {
    if (to > gapFrom) rows.push({ kind: 'gap', count: to - gapFrom, from: listed[gapFrom]!.id });
  };
  for (let i = 0; i < start && i < listed.length; i++) {
    const m = listed[i]!;
    if (!asksPerson(threading[m.id], open)) continue;
    gap(i);
    rows.push({ kind: 'message', message: m });
    ids.add(m.id);
    gapFrom = i + 1;
  }
  if (!ids.size) return NONE_PINNED;
  gap(Math.min(start, listed.length));
  return { rows, ids };
}

/**
 * Where headers go (threadHeaders) with the pinned messages drawn above the window: a gap ends a run,
 * so the first drawn after one has its tab.
 */
export function drawnHeaders(
  pinned: Pinned,
  shown: readonly ChatMessage[],
  threading: ChatThreading,
): Map<string, string> {
  if (!pinned.rows.length) return threadHeaders(shown, threading);
  const runs: ChatMessage[][] = [[]];
  for (const r of pinned.rows) {
    if (r.kind === 'gap') runs.push([]);
    else runs.at(-1)!.push(r.message);
  }
  runs[runs.length - 1] = [...runs.at(-1)!, ...shown];
  return new Map(runs.flatMap((run) => [...threadHeaders(run, threading)]));
}

/** What an ask asks, in one line. */
export function askLine(a: Ask): string {
  switch (a.kind) {
    case 'question':
      return a.question;
    case 'permission':
      if (a.plan) return 'Approve its plan?';
      if (a.questions?.length) return a.questions.map((q) => q.question).join(' · ');
      return a.title ?? `Allow ${a.tool}?`;
    case 'crew':
      return `Archive ${a.agentIds.length} idle ${a.agentIds.length === 1 ? 'agent' : 'agents'}?`;
    case 'notice':
      return a.notice;
  }
}

/** Its answer, once given. */
export function askAnswer(a: Ask): string | undefined {
  if (a.kind === 'crew') return a.kept === undefined ? undefined : a.kept ? 'Kept them' : 'Archived';
  return answerOf(a);
}

/**
 * The person's message split around their words about one thread (`part`), so
 * those can be marked. Null when it isn't split (no part, or it's the whole).
 */
export function splitPart(
  text: string,
  part: readonly [number, number] | null,
): { before: string; part: string; after: string } | null {
  if (!part) return null;
  const start = Math.max(0, Math.min(part[0], text.length));
  const end = Math.max(start, Math.min(part[1], text.length));
  if (start === 0 && end === text.length) return null;
  return { before: text.slice(0, start), part: text.slice(start, end), after: text.slice(end) };
}

/** A row of a thread's history: a message with the asks it asked (each first time), or an ask no message asked. */
export type HistoryRow = { kind: 'entry'; entry: ThreadEntry; asks: Ask[] } | { kind: 'ask'; ask: Ask };

/**
 * A history in the order it happened, each ask inline: under the message that
 * first asked it of the person, or else (an agent's, still with the majordomo)
 * where it was raised.
 */
export function historyRows(history: ThreadHistory): HistoryRow[] {
  const byId = new Map(history.asks.map((a) => [a.id, a]));
  const placed = new Set<string>();
  const rows: HistoryRow[] = history.entries.map((entry) => {
    const asks =
      entry.role === 'asks' || entry.role === 'updates'
        ? entry.askIds.flatMap((id) => {
            const a = byId.get(id);
            if (!a || placed.has(id)) return [];
            placed.add(id);
            return [a];
          })
        : [];
    return { kind: 'entry', entry, asks };
  });
  for (const ask of history.asks) {
    if (placed.has(ask.id)) continue;
    const at = rows.findIndex((r) => r.kind === 'entry' && r.entry.message.createdAt > ask.createdAt);
    rows.splice(at === -1 ? rows.length : at, 0, { kind: 'ask', ask });
  }
  return rows;
}
