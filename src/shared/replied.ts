// Which of an agent's own words the person has replied to: its chat greys them.
// The majordomo's chat goes by its threads (repliedByThreads).

import type { ChatMessage } from './models';
import type { ThreadHistory, ThreadLinkRole } from './threads';

/** When the person wrote it: a queued message counts from when it was written. */
export const writtenAt = (m: ChatMessage): number =>
  (m.body.type === 'user' && m.body.queuedAt) || m.createdAt;

/** The person wrote it (not the majordomo or a worker passing something on). */
export const isPersons = (m: ChatMessage) => m.body.type === 'user' && !m.body.from;

/** In a worker's chat, about one task at a time: everything before the person's latest message. */
export function repliedInWorkersChat(messages: ChatMessage[]): Set<string> {
  const last = messages.findLastIndex(isPersons);
  return new Set(
    messages.slice(0, Math.max(last, 0)).flatMap((m) => (m.body.type === 'assistant' ? [m.id] : [])),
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
 * (ME-224). One that asks something is replied to once each of its asks is
 * closed: answering closes an ask, and one still open after an answer (asked
 * again, or the answer never went) waits on them again. Any other is replied to
 * once the person wrote in its thread after it. One in no thread is never
 * counted: what it's about isn't known.
 */
export function repliedByThreads(
  said: readonly ThreadSaid[],
  isOpen: (askId: string) => boolean,
): Set<string> {
  /** When the person last wrote in each thread. */
  const wrote = new Map<string, number>();
  for (const s of said) {
    if (!isPersons(s.message)) continue;
    const at = writtenAt(s.message);
    for (const t of s.threadIds) wrote.set(t, Math.max(wrote.get(t) ?? 0, at));
  }
  const replied = new Set<string>();
  for (const { message: m, role, askIds, threadIds } of said) {
    if (m.body.type !== 'assistant') continue;
    const done =
      role === 'asks' || role === 'updates'
        ? askIds.every((a) => !isOpen(a))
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
