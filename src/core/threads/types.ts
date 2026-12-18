// The contracts between the parts that build threads (ME-224): the repos (in
// src/core/db, over migration 031), the threads service (worked-out asks,
// Needs-you rows, history), and what that service needs from the agents and
// the majordomo. In-memory fakes of each are in test/fakes/fake-threads.ts.

import type { ChatMessage, IssueRef } from '../../shared/models';
import type {
  Ask,
  MessageThreads,
  AskPayload,
  AskRow,
  AskWaitsOn,
  NeedsYouRow,
  NewThreadLink,
  Thread,
  ThreadHistory,
  ThreadLink,
  ThreadRow,
  ThreadSummary,
  ThreadTarget,
} from '../../shared/threads';

/** The `threads` table. */
export interface IThreadRepo {
  /** The thread an id names now: one merged into its issue's (setIssue) is found as that one, across restarts. */
  get(id: string): ThreadRow | undefined;
  /** The issue's thread, made (with the issue's row in `issues`) if it has none yet. */
  forIssue(issue: IssueRef): ThreadRow;
  /** A thread about no issue. */
  create(input: { title: string; roomId: string | null }): ThreadRow;
  /** The room's crew thread, made if it has none: found by the room, so there's only ever one. */
  forCrew(roomId: string): ThreadRow;
  /**
   * A thread about no issue gets one (a plan with no issue got its issue): its
   * own title and room go. If the issue has a thread already, this one merges
   * into it (its asks and links move there, and it's removed), so an issue
   * never has two. The thread kept. Throws for a crew thread.
   */
  setIssue(threadId: string, issue: IssueRef): ThreadRow;
  /** Tags it (or not) as billed to its room's client (ThreadRow.billClient). */
  setBillClient(threadId: string, on: boolean): void;
  /** Every thread, oldest first. */
  list(): ThreadRow[];
}

/** needs_you rows, as asks: every one has a thread. */
export interface IAskRepo {
  add(agentId: string, threadId: string, payload: AskPayload, id?: string): AskRow;
  get(id: string): AskRow | undefined;
  /** Open ones, oldest first. */
  open(): AskRow[];
  /** A thread's, open and closed, oldest first. */
  inThread(threadId: string): AskRow[];
  /** Per thread with any ask, when an ask in it was last raised or closed. */
  lastAt(): Map<string, number>;
  update(id: string, payload: AskPayload): void;
  /** Keeps the answer with the ask (its payload's `answer`), of a kind that's answered; null takes it off. */
  setAnswer(id: string, answer: string | null): void;
  /** Closes those still open; how many it closed. */
  resolve(ids: readonly string[], at?: number): number;
  reopen(ids: readonly string[]): void;
}

/** message_links, rebuilt with threads. */
export interface IThreadLinkRepo {
  /** Adds it unless the same link is there already; the link as kept. */
  add(link: NewThreadLink): ThreadLink;
  /** Takes a message out of a thread (`in` only), for moving it. */
  removeIn(messageId: string, threadId: string): void;
  /** Takes back what a message settled (it never went): its `settles` links, giving their asks. */
  removeSettles(messageId: string): string[];
  /** A message's links, by seq. */
  of(messageId: string): ThreadLink[];
  /**
   * Everything in a thread, by seq: its `in` links, the links to its asks, and
   * the `details` under its messages.
   */
  inThread(threadId: string): ThreadLink[];
  /** The links to an ask, by seq. */
  forAsk(askId: string): ThreadLink[];
  /** The links added after this seq, by seq. */
  since(seq: number): ThreadLink[];
  /** The highest seq ever given (removing a link doesn't lower it). */
  lastSeq(): number;
}

/** The issues as the app knows them now, read once to look up many (every issue thread's). */
export interface IssueLookup {
  /** As handed out, queued, named or kept, for its thread's title. */
  issue(issueId: string): IssueRef | undefined;
  /** Where an issue is in flight or queued, else the room it was last handed out to (null: none). */
  roomOf(issueId: string): string | null;
}

/** What the threads service needs from the rest of the app (the agents, the majordomo's service). */
export interface ThreadPeers {
  /** The majordomo's agent id, if there is one. */
  leadId(): string | null;
  issues(): IssueLookup;
  /** A room's name as it is now, for its crew thread's title. */
  roomName(roomId: string): string | undefined;
  /** An agent's prompt is still open (else its ask is late). */
  isLive(ask: AskRow): boolean;
  /** Only the person may answer it (a plan to approve, `personOnly`, or the app's own say). */
  onlyThePerson(ask: AskRow): boolean;
  /** It settled by itself (AskSettle's rules). */
  settled(ask: AskRow): boolean;
  /**
   * An answer to an agent's ask: answers its live prompt, else goes to it as a
   * message. Throws if it couldn't go (the ask then stays open).
   */
  toAgent(ask: AskRow, answer: string | string[]): Promise<void>;
  /**
   * The person's words to the majordomo, from a thread or an ask's form,
   * linked `answers` the ask, else `in` the thread, as they're saved: before
   * anything hears of them. Resolves once they're sent or queued (behind the
   * majordomo's reply under way); throws if they couldn't be. `went` then
   * gives the message once it went, or null if the person took it back from
   * the queue (to edit, say: no failure); it throws if it never went (the app
   * closing, a failed send), its words kept in the chat as a note saying so.
   */
  toMajordomo(
    text: string,
    to: { threadId: string; answering?: string },
  ): Promise<{ went: Promise<ChatMessage | null> }>;
  /**
   * The majordomo's error, if what it did last was fail (an error, or a turn
   * that ended in one, as one row a turn), unless the person dismissed it.
   */
  lastError(): { messageId: string; message: string; at: number } | null;
  /** Keeps (across restarts) that the person dismissed this error. */
  dismissError(messageId: string): void;
  /** A thread was merged into another: what's queued for the majordomo in it is that one's now. */
  merged(): void;
}

/** What listing asks takes, for list_threads and list_agents. */
export interface AskFilter {
  agentId?: string;
  threadId?: string;
  waitsOn?: AskWaitsOn;
}

/** The threads service: what waits, in which thread, worked out each time it's asked. */
export interface IThreadService {
  /** Every thread with anything in it, newest first. */
  summaries(): ThreadSummary[];
  /**
   * What Needs-you shows. `summaries`: this change's, when the caller has them
   * already, as working them out goes over every thread's asks again.
   */
  waiting(summaries?: ThreadSummary[]): NeedsYouRow[];
  history(threadId: string): ThreadHistory;
  /** Open asks, worked out (waitsOn, messageId, late, unsent). */
  openAsks(filter?: AskFilter): Ask[];
  get(threadId: string): Thread | undefined;
  /** Where each of these messages sits; one with no links is left out. */
  messageThreads(messageIds: readonly string[]): MessageThreads[];
  /** The thread a target names, made if it's an issue's with none yet, or new. Throws for an unknown id. */
  resolve(target: ThreadTarget): Thread;
  /** The room's crew thread, made if it has none: crew offers are raised in it, and only there. */
  crew(roomId: string): Thread;
  /**
   * A thread about no issue gets one (a plan with none yet, linked to work on
   * an issue): it becomes the issue's thread, merged into it if the issue has
   * one already. Returns the issue's thread.
   */
  setIssue(threadId: string, issue: IssueRef): Thread;
  /** The person's time on it (with no issue) is its room's client's Business Operations, or not. */
  billClient(threadId: string, on: boolean): Thread;

  /**
   * Opens an ask in a thread: the majordomo's, the app's, an agent's. An equal
   * open one there is kept, not doubled (a crew offer: whoever raised it).
   * Throws for an unknown thread, or a
   * crew offer outside its room's crew thread.
   */
  raise(agentId: string, threadId: string, payload: AskPayload): Ask;
  /** The majordomo's message asks these of the person (`asks`), or again (`updates`). */
  asked(messageId: string, askIds: readonly string[], again?: boolean): void;
  /** Places a message in threads (`in`), the person's words about each as `part`. */
  place(messageId: string, placements: ReadonlyArray<{ threadId: string; part?: [number, number] }>): void;
  /** The person's words (`messageId`) close these, as the majordomo said. A crew offer closed so is kept. */
  settle(messageId: string, askIds: readonly string[]): void;
  /** Agents' reports, folded under the majordomo's message about them. */
  fold(reportIds: readonly string[], under: string): void;
  /** Closes what settled by itself (ThreadPeers.settled). A crew offer closed so is kept: else it's offered again. */
  settleMoot(): void;

  /**
   * The person answers an ask: it goes to whoever asked it, then closes with
   * the answer kept (an answer to the majordomo's is a message, linked
   * `answers`, but one to a live prompt, its own too, goes on the prompt). Throws
   * for an unknown or closed ask, or if it couldn't go (then it stays open).
   */
  answer(askId: string, answer: string | string[]): Promise<void>;
  /**
   * The majordomo answers an agent's ask (answer_agent) with the person's
   * words: `quoting` is their message it's from, anywhere in the thread (linked
   * `settles`). Goes to the agent, then closes. Throws as `answer` does.
   */
  relay(askId: string, answer: string | string[], quoting: string): Promise<void>;
  /**
   * The person's message never went (AgentManager.markUnsent): the asks it
   * settled or answered open again, unless something else closed them too,
   * and the window hears (it shows as unsent wherever it's linked, and an
   * ask's form puts it back in its box).
   */
  neverWent(messageId: string): void;
  /** A room was removed, taking its crew thread and its agents' asks (RoomRepo.remove): the window hears. */
  roomRemoved(): void;
  /**
   * A reply, error or turn's end was saved in the majordomo's chat: if that
   * brought its error row (ThreadPeers.lastError) or took it away, the window,
   * badge and notices hear.
   */
  majordomoWrote(): void;
  /** An agent's prompt was answered where it showed (its chat): its ask closes. */
  closePrompt(requestId: string): void;
  /**
   * An agent's prompt was cut off with its turn: what that settled closes, and
   * its questions stay open, late, for the window to show as such.
   */
  promptCut(requestId: string): void;
  /** Closes one unanswered (a crew offer kept). Throws for a live prompt, or an unknown or closed ask. */
  dismiss(askId: string): void;
  /**
   * The app closes an ask that no longer applies (a crew offer whose agents all
   * went): no answer is kept, nor a crew offer's `kept`, as the person never
   * chose. Throws for an unknown ask, or one whose answer is on its way; leaves
   * a closed one as it is (it may have been answered meanwhile).
   */
  withdraw(askId: string): void;
  /**
   * Narrows an open ask in place (a crew offer some of whose agents went): the
   * same ask, so it stays one card and isn't notified again (an unchanged
   * payload changes nothing). Throws for an unknown or closed ask, one whose
   * answer is on its way, a payload of another kind, or one carrying an answer
   * or `kept` (those are set as it closes).
   */
  update(askId: string, payload: AskPayload): Ask;
  /** The person writes in a thread. */
  reply(threadId: string, text: string): Promise<void>;
  /** Moves a message the majordomo placed in the wrong thread. */
  move(messageId: string, from: string, to: string): void;
  dismissError(messageId: string): void;

  /**
   * Called with each change, to publish threads-changed, with the messages
   * whose links changed (none if only asks did), to publish thread-links-changed,
   * and the threads it changed (null: any may have), so a thread's history
   * that shows loads again only when it changed.
   */
  onChange(listener: (messageIds: string[], threadIds: string[] | null) => void): () => void;
}
