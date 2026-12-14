// Which of an agent's own words the person has replied to: its chat greys them.

import type { ChatLinks, ChatMessage, MessageLink, NeedsYouItem } from './models';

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
