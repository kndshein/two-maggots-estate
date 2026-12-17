// Threads (ME-224): one place for each topic. A thread is about a Linear issue,
// or anything else (then it has a title of its own). Everything about it lives
// there: the person's words, the majordomo's messages, agents' reports (folded
// under the majordomo's message about them) and every question. Needs-you, the
// pills and the counts are worked out from the threads' open asks, never stored.

import type { ShownPermission } from './agent-events';
import type { ChatMessage, IssueRef, RoomTag } from './models';
import type { Question } from './questions';

/** A thread as stored: an issue's title and room aren't kept with it (they're the issue's). */
export interface ThreadRow {
  id: string;
  /** The issue it's about. Set: no title or room of its own. */
  issueId: string | null;
  /** Its own title, when it's about no issue and isn't a crew thread. */
  title: string | null;
  /** Its own room, when it's about no issue (null: about no room). */
  roomId: string | null;
  /**
   * A room's crew thread, where its crew offers are asked: one per room, with
   * `roomId` set and no title (it's shown as crewTitle of the room's name as it
   * is now, so a renamed room's reads right).
   */
  crew: boolean;
  /** The majordomo tagged it: the person's time on it (with no issue) is its room's client's Business Operations. */
  billClient: boolean;
  createdAt: number;
}

/** A crew thread's title. */
export const crewTitle = (roomName: string) => `Crew: ${roomName}`;

/** A thread as shown. */
export interface Thread {
  id: string;
  issue: IssueRef | null;
  /** The issue's title, or its own. */
  title: string;
  /** Its own room, or where its issue is in flight or queued; null: neither. */
  roomId: string | null;
  /** A room's crew thread (ThreadRow.crew). */
  crew?: true;
  /** ThreadRow.billClient. */
  billClient?: true;
  createdAt: number;
}

/**
 * How the majordomo (or the window) names a thread: one there is, the one for
 * an issue (made if there's none yet), or a new one about no issue.
 */
export type ThreadTarget = { id: string } | { issueId: string } | { new: string; room?: string };

export const ASK_KINDS = ['question', 'permission', 'crew', 'notice'] as const;
export type AskKind = (typeof ASK_KINDS)[number];

/**
 * When a question settles by itself, without an answer (the old Decision's
 * rules, see LeadService.settledBy): the hand-out it was asked about is
 * done, released or left the room; the queued work it asks to start left the
 * queue (or the room is full); work was handed out on the plan it asks to choose.
 * `room` and `issue` are as they were when it was asked (a thread's own room is
 * worked out as it is now).
 */
export interface AskSettle {
  room: RoomTag;
  issue?: IssueRef;
  handOut?: string;
  queuedId?: string;
  plan?: true;
}

/** What an ask is, as stored (needs_you.payload_json; its kind has a column of its own). */
export type AskPayload =
  /**
   * A question in words. The majordomo's (tell_papa's asks), the app's (a
   * plan to choose, queued work to start), or an agent's "Needs an answer"
   * line. Never a live prompt: those are 'permission'.
   */
  | {
      kind: 'question';
      question: string;
      options?: string[];
      settle?: AskSettle;
      /** The answer once given (the person's words, or the majordomo's for an agent's). */
      answer?: string;
    }
  /**
   * An agent's live prompt: a tool to allow, a plan to approve, or its
   * AskUserQuestion (with `questions`: one answer each). `personOnly`: why only
   * the person may answer it (kept, so it still holds once the prompt is late).
   */
  | ({ kind: 'permission'; personOnly?: string; answer?: string } & ShownPermission)
  /**
   * A room has more agents than its crew needs: these idle ones can be
   * archived. Asked only in the room's crew thread. `kept`: the person chose
   * to keep them (set as it closes).
   */
  | { kind: 'crew'; agentIds: string[]; kept?: boolean }
  /**
   * Something the majordomo wants the person to know, not a question: it waits
   * on them, turning its room's card yellow, until they mark it seen ("Got it").
   * `notice`: what to know, in one line; the message that tells it says the rest.
   */
  | { kind: 'notice'; notice: string };

/** An ask as stored. `agentId`: whose it is, the majordomo's or the agent's that asked it. */
export type AskRow = AskPayload & {
  id: string;
  agentId: string;
  threadId: string;
  createdAt: number;
  resolvedAt: number | null;
};

/**
 * Who an open ask waits on, worked out as it's listed. An agent's waits on the
 * majordomo until a message of the majordomo's asks it of the person (an
 * `asks` link: the same row, never a second card), unless only the person may
 * answer it (a plan to approve, or `personOnly`). The
 * majordomo's and the app's own, and crew offers, wait on the person.
 */
export type AskWaitsOn = 'papa' | 'majordomo';

/** An ask as shown: worked out each time it's listed, never stored. */
export type Ask = AskRow & {
  waitsOn: AskWaitsOn;
  /** The message that last asked it of the person, if one did. */
  messageId?: string;
  /** An agent's prompt that's gone (its turn ended, the app restarted): the answer goes to it as a message. */
  late?: true;
  /** The person's answer to it is on its way (queued for the majordomo, say): it closes once that's sent. */
  inHand?: true;
  /** The person's latest answer that never went (the app closed while it was queued). */
  unsent?: { text: string; reason: string; createdAt: number };
};

/**
 * How a message is linked into a thread. Exactly one of `threadId`, `askId`
 * and `under` is set: the thread of an ask, or of the message a report is
 * under, is that one's, not stored again.
 *   in       the message is in `threadId` (the person's message may be in several; `part` is their words about it)
 *   asks     the majordomo's message asks `askId` of the person
 *   updates  it asks `askId` again (a follow-up: still the one ask)
 *   answers  the person's answer to `askId` (from its form, in Needs-you or the thread)
 *   settles  the person's words the majordomo closed `askId` with (place_message)
 *   details  an agent's report, folded under the majordomo's message `under` (from the turn that read it)
 */
export const THREAD_LINK_ROLES = ['in', 'asks', 'updates', 'answers', 'settles', 'details'] as const;
export type ThreadLinkRole = (typeof THREAD_LINK_ROLES)[number];

export interface ThreadLink {
  /** The order links were made in (never used again). */
  seq: number;
  messageId: string;
  role: ThreadLinkRole;
  threadId: string | null;
  askId: string | null;
  under: string | null;
  /** For `in` on the person's message: where in its text their words about the thread are, [start, end). */
  part: [number, number] | null;
  /** When the message was written (before it waited in a queue, if it did). */
  at: number;
}

export type NewThreadLink = Omit<ThreadLink, 'seq' | 'at'> & { at?: number };

/** A thread with what it waits on, for the inbox, Needs-you, room pages and the majordomo's list_threads. */
export interface ThreadSummary {
  thread: Thread;
  /** Its open asks, oldest first. */
  asks: Ask[];
  /** Its latest message from the majordomo (or the person's, if there's none), and whose it is. */
  latest: { messageId: string; text: string; at: number; from: 'majordomo' | 'person' } | null;
  /** When anything last happened in it. */
  lastAt: number;
}

/**
 * Where a message sits, for a chat that groups by thread (the majordomo's):
 * the threads it's in, directly or through the asks it asks, updates, answers
 * or settles (closed ones too), and the message it's folded under as details.
 * As a ThreadEntry, without the message and across threads.
 */
export interface MessageThreads {
  messageId: string;
  threadIds: string[];
  /** Its strongest link, as ThreadEntry's role; `details` only when that's all it is. */
  role: ThreadLinkRole;
  /** The asks it asked, updated, answered or settled. */
  askIds: string[];
  /** For `details`: the message it's folded under. */
  under: string | null;
}

/** One message in a thread's history. */
export interface ThreadEntry {
  message: ChatMessage;
  /** How it's in the thread (its strongest link: answers and settles over in). */
  role: Exclude<ThreadLinkRole, 'details'>;
  /** The asks it asked, answered or settled. */
  askIds: string[];
  /** The person's words about this thread, in a message about several. */
  part: [number, number] | null;
  /** Agents' reports folded under it, oldest first. */
  details: ChatMessage[];
}

/** A thread's whole history, from every chat, oldest first. */
export interface ThreadHistory {
  thread: Thread;
  entries: ThreadEntry[];
  /** Its asks, open and closed, oldest first. */
  asks: Ask[];
}

/**
 * The majordomo's latest turn ended in an error: a row in Needs-you, worked
 * out, never stored. Gone once it replies fine again, or the person dismisses
 * it (the one thing kept: which error was dismissed).
 */
export interface MajordomoError {
  agentId: string;
  /** The error's message in its chat. */
  messageId: string;
  message: string;
  at: number;
}

/** What Needs-you shows: one row per thread waiting on the person, and the majordomo's error. */
export type NeedsYouRow =
  { kind: 'thread'; summary: ThreadSummary } | { kind: 'error'; error: MajordomoError };

/** The kinds that are answered: a crew offer is kept or not, a notice seen. */
export const ANSWERED_KINDS = ['question', 'permission'] as const satisfies readonly AskKind[];
export const isAnswered = (kind: AskKind): kind is (typeof ANSWERED_KINDS)[number] =>
  (ANSWERED_KINDS as readonly AskKind[]).includes(kind);

/** The questions an ask's form puts (QuestionForm): an agent's AskUserQuestion, or a question with options to pick. */
export function askQuestions(ask: AskPayload): Question[] | null {
  if (ask.kind === 'permission') return ask.questions ?? null;
  if (ask.kind === 'question' && ask.options?.length)
    return [{ question: ask.question, options: ask.options.map((label) => ({ label })) }];
  return null;
}

/** The answer kept on an ask, of a kind that's answered. */
export const answerOf = (p: AskPayload): string | undefined =>
  isAnswered(p.kind)
    ? (p as Extract<AskPayload, { kind: (typeof ANSWERED_KINDS)[number] }>).answer
    : undefined;

/** Its asks that wait on the person. */
export const papaAsks = (s: ThreadSummary): Ask[] => s.asks.filter((a) => a.waitsOn === 'papa');

/** Whether a thread waits on the person. */
export const waitsOnPapa = (s: ThreadSummary): boolean => papaAsks(s).length > 0;

/** Since when a thread has waited on the person: its oldest ask that does (null: none does). */
export const waitingSince = (s: ThreadSummary): number | null => {
  const asks = papaAsks(s);
  return asks.length ? Math.min(...asks.map((a) => a.createdAt)) : null;
};

/**
 * What an agent waits on, for its pill: the person if any of its asks does,
 * else the majordomo if any waits on it; null: nothing.
 */
export function agentWaitsOn(agentId: string, threads: readonly ThreadSummary[]): AskWaitsOn | null {
  let found: AskWaitsOn | null = null;
  for (const s of threads)
    for (const a of s.asks) {
      if (a.agentId !== agentId) continue;
      if (a.waitsOn === 'papa') return 'papa';
      found = 'majordomo';
    }
  return found;
}

/** A room's threads, newest first. */
export const roomThreads = (roomId: string, threads: readonly ThreadSummary[]): ThreadSummary[] =>
  threads.filter((s) => s.thread.roomId === roomId).sort((a, b) => b.lastAt - a.lastAt);

/**
 * What a room's card takes the person to while it waits on them: the oldest
 * of the room's asks that wait on them, in its thread, and the message that
 * last asked it of them if one did. Null: nothing in the room waits on them.
 */
export function roomWaitingAsk(
  roomId: string,
  threads: readonly ThreadSummary[],
): { threadId: string; askId: string; messageId?: string } | null {
  let first: Ask | null = null;
  for (const s of threads) {
    if (s.thread.roomId !== roomId) continue;
    const a = papaAsks(s)[0];
    if (a && (!first || a.createdAt < first.createdAt)) first = a;
  }
  if (!first) return null;
  return {
    threadId: first.threadId,
    askId: first.id,
    ...(first.messageId ? { messageId: first.messageId } : {}),
  };
}

/** The rooms with a thread waiting on the person. */
export const roomsWaiting = (threads: readonly ThreadSummary[]): Set<string> =>
  new Set(threads.flatMap((s) => (s.thread.roomId && waitsOnPapa(s) ? [s.thread.roomId] : [])));
