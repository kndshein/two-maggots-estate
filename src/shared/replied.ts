// Which of an agent's own words the person has replied to: its chat greys them.
// repliedInMajordomosChat reads the old decision links, for core/notify until the
// threads replace them (ME-224); the window reads threads (repliedByThreads).

import type { ChatLinks, ChatMessage, MessageLink, NeedsYouItem } from './models';
import type { ThreadHistory, ThreadLinkRole } from './threads';

/** When the person wrote it: a queued message counts from when it was written. */
export const writtenAt = (m: ChatMessage): number =>
  (m.body.type === 'user' && m.body.queuedAt) || m.createdAt;

const isPersons = (m: ChatMessage) => m.body.type === 'user' && !m.body.from;

/** In a worker's chat, about one task at a time: everything before the person's latest message. */
export function repliedInWorkersChat(messages: ChatMessage[]): Set<string> {
  const last = messages.findLastIndex(isPersons);
  return new Set(
    messages.slice(0, Math.max(last, 0)).flatMap((m) => (m.body.type === 'assistant' ? [m.id] : [])),
  );
}

/**
 * In the majordomo's chat, about many things at once: only what the person's
 * later messages are known to be about (their links). One that asks decisions is
 * replied to once each was answered, replied to or closed (not in `open`); any
 * other, once a message is about its room, or if it has none, about no room.
 */
export function repliedInMajordomosChat(
  messages: ChatMessage[],
  { links, since }: ChatLinks,
  open: ReadonlyMap<string, Pick<NeedsYouItem & { kind: 'decision' }, 'answeredAt'>>,
): Set<string> {
  const asks = new Map<string, MessageLink[]>();
  /** When the person last wrote about each room (null: about none). */
  const wrote = new Map<string | null, number>();
  /** The last link by which they replied to each decision. */
  const replies = new Map<string, number>();
  const answers = new Set<string>();
  for (const l of links) {
    if (l.role === 'asks' || l.role === 'updates') {
      asks.set(l.messageId, [...(asks.get(l.messageId) ?? []), l]);
      continue;
    }
    wrote.set(l.roomId, Math.max(wrote.get(l.roomId) ?? 0, l.at));
    if (l.role === 'answers') answers.add(l.messageId);
    if (l.role !== 'settles' && l.decisionId) replies.set(l.decisionId, l.seq);
  }
  // What messages from before links were kept are about isn't known, so any counted.
  const unknownUntil = messages.reduce(
    (at, m) => (isPersons(m) && m.createdAt < since && !answers.has(m.id) ? Math.max(at, writtenAt(m)) : at),
    0,
  );
  const replied = (m: ChatMessage & { body: { type: 'assistant' } }) => {
    const asked = asks.get(m.id);
    if (asked)
      return asked.every(({ decisionId, seq }) => {
        const d = open.get(decisionId!);
        return !d || Boolean(d.answeredAt) || (replies.get(decisionId!) ?? 0) > seq;
      });
    return m.createdAt < unknownUntil || m.createdAt < (wrote.get(m.body.roomId ?? null) ?? 0);
  };
  return new Set(
    messages.flatMap((m) =>
      m.body.type === 'assistant' && replied(m as ChatMessage & { body: { type: 'assistant' } })
        ? [m.id]
        : [],
    ),
  );
}

/** A message as threads place it: a ThreadEntry's, or the chat's worked out from its thread links. */
export interface ThreadSaid {
  message: ChatMessage;
  role: ThreadLinkRole;
  /** The asks it asked, answered or settled. */
  askIds: readonly string[];
  /** The threads it's in (through its asks for asks, updates, answers and settles). */
  threadIds: readonly string[];
}

/**
 * Which of the majordomo's messages the person has replied to, by threads
 * (ME-224). One that asks something is replied to once each of its asks closed
 * or was answered after it (an `answers` link; a later ask again keeps it
 * open); any other once the person wrote in its thread after it. One in no
 * thread is never counted: what it's about isn't known.
 */
export function repliedByThreads(said: readonly ThreadSaid[], isOpen: (askId: string) => boolean): Set<string> {
  /** When the person last wrote in each thread, and last answered each ask. */
  const wrote = new Map<string, number>();
  const answered = new Map<string, number>();
  for (const s of said) {
    if (!isPersons(s.message)) continue;
    const at = writtenAt(s.message);
    for (const t of s.threadIds) wrote.set(t, Math.max(wrote.get(t) ?? 0, at));
    if (s.role === 'answers')
      for (const a of s.askIds) answered.set(a, Math.max(answered.get(a) ?? 0, at));
  }
  const replied = new Set<string>();
  for (const { message: m, role, askIds, threadIds } of said) {
    if (m.body.type !== 'assistant') continue;
    const asks = role === 'asks' || role === 'updates';
    const done = asks
      ? askIds.every((a) => !isOpen(a) || (answered.get(a) ?? 0) > m.createdAt)
      : threadIds.length > 0 && threadIds.every((t) => (wrote.get(t) ?? 0) > m.createdAt);
    if (done) replied.add(m.id);
  }
  return replied;
}

/** What the person has replied to in one thread's history. */
export function repliedInThread(history: ThreadHistory): Set<string> {
  const open = new Set(history.asks.flatMap((a) => (a.resolvedAt === null ? [a.id] : [])));
  return repliedByThreads(
    history.entries.map((e) => ({ ...e, threadIds: [history.thread.id] })),
    (id) => open.has(id),
  );
}
