// Needs-you (BUILD_SPEC phase 4): everything waiting on the person, in one
// list backed by the `needs_you` table. Items come from the agents' events:
// permission prompts, the majordomo's questions and the decisions its replies
// leave to the person, errors and finished turns.
// New items raise a notification, except during do-not-disturb hours, when
// they wait silently and one summary follows when the hours end.
//
// Kept quiet on purpose: no "finished" item for an agent the person is looking
// at, unless it needs an answer, and none (nor errors) for work the majordomo
// handed out, including what a worker does after its task ended: the majordomo
// hears about those itself (LeadService.hears) and reports back.
//
// Looking at an agent's chat clears nothing: what it said or asked stays until
// the person writes to it (from the card or in its chat) or dismisses it. The
// majordomo's chat is about many things, so a message there clears only what
// it's about. Cards a message cleared come back if it turns out it never went.
//
// Questions outlive the turn that asked them, and a restart: an agent's are
// then answered with a message to it (late), and the majordomo's become
// decisions, which its next turns can see and close.
//
// A decision the person answered leaves them alone (inHand) while the majordomo
// or an agent is on it, and waits on them again once that stops with it still
// open. That's worked out from the record each time it's listed, never stored,
// so nothing answered can stay hidden by mistake across a restart.
//
// It also offers, one ask per room in the room's crew thread, to archive the
// agents a room has beyond its crew (LeadService.spareIn), without a
// notification: see reviewCrew. That needs the threads service.
//
// Threads (ME-224): given the threads service, what waits on the person is
// worked out there instead (one row per thread). This service then notifies of
// each ask that newly waits on them (crew offers aside), publishes the threads as they change, and
// counts what waits for the badge. The card kinds above go once that's wired in.

import { randomUUID } from 'node:crypto';
import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';
import { publishLinks } from '../lead/message-links';
import { agentUncommitted } from '../rooms/worktrees';
import type { AppEvent } from '../../shared/ipc';
import { needsAnswer } from '../../shared/needs-answer';
import { withAnswers, type Question } from '../../shared/questions';
import { repliedInMajordomosChat } from '../../shared/replied';
import {
  inFlightKey,
  waitsOnPerson,
  type Agent,
  type AskedDecision,
  type ChatMessage,
  type Decision,
  type DoNotDisturb,
  type IssueRef,
  type NeedsYouItem,
  type NeedsYouPayload,
  type Room,
  type RoomTag,
} from '../../shared/models';
import { inDoNotDisturb } from '../../shared/settings';
import { turnFailed } from '../../shared/agent-events';
import { plainText } from './plain-text';
import type { IThreadService } from '../threads/types';
import type { Ask, NeedsYouRow } from '../../shared/threads';

/** What the majordomo's question gets when its turn ends unanswered. */
const noAnswer = (id: string) =>
  `The person hasn't answered yet, and this turn is over. The question stays listed in Needs-you, as decision ${id}: their answer comes as a message.`;

/** What an agent whose questions are answered by a message reads instead of an answer to them. */
const ANSWERED_IN_CHAT = 'The person answered in the chat instead: their message follows.';

/** A notification to show. Clicking it should open `threadId`, if set, else `agentId`, if set. */
export interface Notice {
  title: string;
  body: string;
  agentId?: string;
  threadId?: string;
}

/** Text on one line, cut to `n` characters (error messages: they aren't Markdown). */
const oneLine = (t: string, n: number) => cut(t.replace(/\s+/g, ' '), n);

/** Shortens stored text, keeping its lines and Markdown (the panel shows it formatted). */
const cut = (t: string, n: number) => {
  const s = t.trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

type CrewAsk = Extract<Ask, { kind: 'crew' }>;
type DoneItem = NeedsYouItem & { kind: 'done' };
type DecisionItem = NeedsYouItem & { kind: 'decision' };
/** An agent's questions: asked as a tool prompt, so they block it like one. */
type AgentQuestions = NeedsYouItem & { kind: 'permission'; questions: Question[] };

const isAgentQuestions = (i: NeedsYouItem): i is AgentQuestions =>
  i.kind === 'permission' && Boolean(i.questions?.length);

/** A question on its own, as a decision reads: its options at the end. */
const withOptions = (question: string, options: string[] = []) =>
  options.length ? `${question} (${options.join(' / ')})` : question;

const textOf = (questions: Question[]) => questions.map((q) => q.question).join('\n');

/** What this service needs from LeadService (made after it): for reviewCrew, and for handed-out work. */
export interface LeadWatch {
  rooms: () => Room[];
  /** LeadService.spareIn. */
  spare: (roomId: string) => Array<{ surplus: number; agents: Agent[] }>;
  /** LeadService.hears. */
  hears: (agentId: string) => boolean;
  /** LeadService.decisionSettled. */
  settled: (d: Decision & { id?: string }) => boolean;
  /** LeadService.workingOn. */
  working: (d: Decision & { id: string }) => boolean;
  /** LeadService.decisionsOn. */
  decisionsOn: (agentId: string) => string[];
  /** LeadService.personAnswered. */
  answered: (agentId: string, questions: Question[], answers: string[]) => void;
}

/** What asks a decision: the majordomo's own message (tell_papa), or what raised it, if the app did. */
export interface AskedBy {
  messageId?: string;
  /** The report or the app's message, for when the reply says nothing about its room. */
  raisedBy?: string;
  /** The decision this asks again, if it does (open, or left by the same reply); or for a new one, its id. */
  updates?: string;
  /** Whether what it asks was seen to before the reply ended, so there's nothing to ask. */
  moot?: () => boolean;
  /** The person's messages to the agent that asked it, from before this opened: replies to it. */
  replies?: () => string[];
}

/** A decision a reply under way leaves to the person. */
interface Coming extends AskedBy {
  /** What it has (or will have) as a Needs-you item. */
  id: string;
  d: Decision;
  raisedAt: number;
}

/** Kinds that show the person hasn't seen what an agent said or asked yet. */
const UNSEEN: ReadonlySet<NeedsYouItem['kind']> = new Set(['permission', 'question', 'error', 'done']);

export class NeedsYouService {
  private viewing: { agentId: string | null; focused: boolean; threadId?: string | null } = {
    agentId: null,
    focused: false,
  };
  private answers = new Map<string, (answer: string) => void>();
  /** Notifications held back during do-not-disturb. */
  private held = 0;
  /** Per agent (the majordomo), the decisions its reply under way leaves to the person. */
  private coming = new Map<string, Coming[]>();
  /**
   * The last message link made before each agent's (the majordomo's) last turn
   * ended, or before the app started: it's done with the replies up to there.
   */
  private doneUpTo = new Map<string, number>();
  /** When each agent last failed, to tell one error that arrives twice from the next. */
  private erredAt = new Map<string, number>();
  private linksAtStart: number;
  /**
   * Decisions that opened in hand, as the person had written to the agent whose
   * question it is, perhaps without seeing it: they're notified once it waits on them.
   */
  private unheard = new Set<string>();
  /** The decisions in hand when the list was last published, to tell when that changes. */
  private inHand = '';
  private timer: ReturnType<typeof setInterval> | undefined;
  private lead: LeadWatch | undefined;
  /** Closed (the app is quitting): what agents do as they stop isn't kept. */
  private closed = false;
  private unsubscribe: (() => void) | undefined;
  /** Per room, the latest crew review: an earlier one still checking worktrees gives way to it. */
  private crewReviews = new Map<string, number>();
  /** Rooms whose crew review may open an offer: kept until a review gets to the end. */
  private crewOpening = new Set<string>();
  /** Agents with a terminal open, to tell when one closes. */
  private inTerminal = new Set<string>();
  /** Each room's own limit, to tell when one changes. */
  private roomLimits = new Map<string, number | null>();
  /** What waited on the person in the threads when they last changed (ask ids, and the error's message): to notify of what's new. */
  private threadsWaiting = new Set<string>();
  private unsubscribeThreads: (() => void) | undefined;

  /** Reads only: nothing is changed, watched or timed until start(). */
  constructor(
    private readonly deps: {
      repos: Repos;
      hub: EventHub;
      agents: AgentManager;
      notify: (notice: Notice) => void;
      /** Do-not-disturb hours, from the person's settings. */
      dnd: () => DoNotDisturb;
      now?: () => Date;
      /** The threads service (ME-224): what waits on the person is worked out there. */
      threads?: IThreadService;
    },
  ) {
    this.linksAtStart = deps.repos.links.lastSeq();
    // Here, not in start(): what listens for a turn's end hears it in the order the services are made.
    deps.agents.onTurnEnd((agentId) => {
      if (this.closed) return;
      // A reply that ended without a turn_end event (its session crashed or stopped):
      // what it was to ask still waits on the person. The transcript has its end already.
      this.endTurn(agentId, true);
      this.inHandChanged();
      // A turn outside a task (the person's chat with it, or one it starts itself after a task).
      // A task handed out ends later, when LeadService closes it (after any background work),
      // and that reviews it again.
      this.reviewCrewOf(agentId, true);
    });
  }

  /** Tidies what the last run left, then keeps the list up to date. Not on a folder on hold (app.ts). */
  start(): void {
    const { repos, hub } = this.deps;
    // Nothing is live after a restart: what a tool prompt asked to do can't be allowed any more.
    const open = repos.needsYou.open();
    repos.needsYou.resolve(
      open.filter((i) => i.kind === 'permission' && !isAgentQuestions(i)).map((i) => i.id),
    );
    for (const i of open) this.keepQuestion(i);
    this.convertPlans();
    this.linksAtStart = repos.links.lastSeq();
    this.unsubscribe = hub.subscribe((e) => this.handle(e));
    const { threads } = this.deps;
    if (threads) {
      // What waits already was notified of in the run before.
      this.threadsWaiting = waitingKeys(threads.waiting());
      this.unsubscribeThreads = threads.onChange((ids) => this.threadsChanged(ids));
      // Crew cards from before crew offers were asks: nothing narrows or closes them now,
      // and the first review (watchLead) offers their agents again, as asks.
      repos.needsYou.resolve(open.filter((i) => i.kind === 'crew').map((i) => i.id));
    }
    this.timer = setInterval(() => this.flushHeld(), 60_000);
    this.timer.unref?.();
  }

  /**
   * What's open, with what the person sees on it: what an agent said in full,
   * what was said about a decision, an answer that never went, and whether one
   * that did is in hand, so that it doesn't wait on them now (see waiting).
   * Those are listed too, as the chat shows what they're about.
   */
  list(): NeedsYouItem[] {
    const items = this.open();
    if (!items.length) return items;
    const { links } = this.deps.repos;
    const answered = this.answeredAt(items);
    const unsent = links.unsentAnswers();
    const inHand = this.handled(items, unsent);
    return items.map((i): NeedsYouItem => {
      const lost = unsent.get(i.id);
      const lostBody = lost?.body.type === 'note' && lost.body.unsent ? lost.body : undefined;
      const shown: NeedsYouItem = {
        ...i,
        ...(inHand.has(i.id) ? { inHand: true as const } : {}),
        ...(lost && lostBody?.unsent
          ? { unsent: { text: lostBody.text, reason: lostBody.unsent.reason, createdAt: lost.createdAt } }
          : {}),
      };
      if (shown.kind === 'done') return this.withReply(shown);
      if (isAgentQuestions(shown)) return this.isLive(shown) ? shown : { ...shown, late: true };
      if (shown.kind !== 'decision') return shown;
      const messageId = links.asked(i.id)?.messageId;
      const thread = links.thread(i.id);
      const at = answered.get(i.id);
      return {
        ...shown,
        ...(messageId ? { messageId } : {}),
        ...(thread.length ? { thread } : {}),
        ...(at !== undefined ? { answeredAt: at } : {}),
      };
    });
  }

  /** A finished item with what the agent said last, and the question that leaves to the person, if any. */
  private withReply(item: DoneItem): DoneItem {
    const body = item.messageId ? this.deps.repos.messages.get(item.messageId)?.body : undefined;
    if (body?.type !== 'assistant') return item;
    // The majordomo asks with decisions instead.
    const isLead = this.deps.agents.get(item.agentId)?.role === 'lead';
    const asks = isLead ? undefined : needsAnswer(body.text);
    return { ...item, summary: body.text, ...(asks ? { asks } : {}) };
  }

  /** Whether the agent still waits on the prompt, so an answer can go straight back to it. */
  private isLive(item: AgentQuestions): boolean {
    return this.deps.agents.openPermissions(item.agentId).some((p) => p.requestId === item.requestId);
  }

  /** What waits on the person now. */
  waiting(): NeedsYouItem[] {
    return this.list().filter(waitsOnPerson);
  }

  /**
   * The items the person answered that are being seen to: their answer is on its
   * way to the agent, or for a decision (the others close once it's there), the
   * turn under way is the one that got it (the majordomo's, or that of the agent
   * they wrote to), or work on it is under way (LeadService.workingOn). Not one
   * whose latest answer never went: that waits on them, whatever else is going on.
   */
  private handled(items: NeedsYouItem[], unsent: Map<string, ChatMessage>): Set<string> {
    const { agents, repos } = this.deps;
    const replies = repos.links.replies();
    const onTheWay = new Set(agents.answersOnTheWay().map((a) => a.decisionId));
    return new Set(
      items
        .filter((i) => {
          if (onTheWay.has(i.id)) return true;
          const reply = replies.get(i.id);
          if (i.kind !== 'decision' || !reply || unsent.has(i.id)) return false;
          const on = (id: string) =>
            reply.seq > (this.doneUpTo.get(id) ?? this.linksAtStart) && agents.isBusy(id);
          return on(i.agentId) || on(reply.to) || (this.lead?.working(i) ?? false);
        })
        .map((i) => i.id),
    );
  }

  /** What's open, as stored. */
  private open(): NeedsYouItem[] {
    return this.deps.repos.needsYou.open();
  }

  /**
   * When the person last answered each item since it was last asked (when they
   * wrote it), counting answers still on their way to the agent.
   */
  private answeredAt(items: NeedsYouItem[]): Map<string, number> {
    const at = this.deps.repos.links.answeredAt();
    const asked = new Set(items.map((i) => i.id));
    for (const a of this.deps.agents.answersOnTheWay())
      if (asked.has(a.decisionId)) at.set(a.decisionId, Math.max(at.get(a.decisionId) ?? 0, a.at));
    return at;
  }

  /**
   * The person's answer, typed on a card: it goes to the card's agent as their
   * own message, the majordomo's waiting its turn in its queue, as one typed in
   * the chat. Saved as they wrote it, and linked to the card; what it answers is
   * told apart from their words, so a decision's question can't count as their
   * words when the majordomo closes it (decided). The card stops waiting on them
   * at once. A decision stays open until the majordomo closes it, since the
   * answer may not settle it; any other card closes once the agent has it.
   */
  async reply(id: string, text: string): Promise<void> {
    const item = this.deps.repos.needsYou.get(id);
    if (!item || item.resolvedAt) throw new Error('That’s no longer open, so your answer wasn’t sent.');
    if (item.kind !== 'decision' && item.kind !== 'done' && item.kind !== 'error')
      throw new Error('That can’t be answered with a message.');
    const answer = text.trim();
    if (!answer) throw new Error('Write your answer first.');
    await this.sendAnswer(item, answer, this.prefaceFor(item));
  }

  /** What the agent is told a card's answer is to, where its own chat doesn't make that clear. */
  private prefaceFor(item: NeedsYouItem & { kind: 'decision' | 'done' | 'error' }): string | undefined {
    const follows = 'Their words follow, as they wrote them.';
    if (item.kind === 'decision') {
      // Its current name: the room may have been renamed since.
      const room = item.room && (this.deps.repos.rooms.get(item.room.id)?.name ?? item.room.name);
      const about = room ? ` about ${room}` : '';
      return `[The app: the person answered this from Needs-you. It's their answer to decision ${item.id}${about}: "${item.question}". ${follows}]`;
    }
    // A worker's chat is about one thing at a time; the majordomo may have said more since.
    if (this.deps.agents.get(item.agentId)?.role !== 'lead') return undefined;
    const said = item.kind === 'error' ? item.message : this.withReply(item).summary;
    const what = item.kind === 'error' ? 'the error' : 'your message';
    return `[The app: the person answered ${said ? `${what} "${oneLine(said, 300)}"` : 'your last reply'} from Needs-you. ${follows}]`;
  }

  private async sendAnswer(item: NeedsYouItem, answer: string, preface?: string): Promise<void> {
    const sent = this.deps.agents.send(item.agentId, answer, {
      answering: item.id,
      ...(preface ? { preface } : {}),
    });
    // On its way now; starting the agent's session can take a while.
    this.publish();
    try {
      await sent;
    } finally {
      this.publish();
    }
  }

  /**
   * The person's answers to an agent's questions, one each: straight back to
   * the prompt while the agent waits on it, else as their message to it, with
   * the questions told apart from their words. Returns whether it still waited.
   */
  async answerQuestions(requestId: string, answers: string[]): Promise<boolean> {
    const { agents } = this.deps;
    if (agents.openPermissions().some((p) => p.requestId === requestId)) {
      const p = agents.answerQuestion(requestId, answers);
      this.lead?.answered(p.agentId, p.questions ?? [], answers);
      return true;
    }
    const item = this.open().find(
      (i): i is AgentQuestions => isAgentQuestions(i) && i.requestId === requestId,
    );
    if (!item) throw new Error('Those questions are no longer open, so your answer wasn’t sent.');
    // Checks them as for a live prompt: one for each.
    withAnswers({}, item.questions, answers);
    const list = item.questions.map((q) => `"${q.question}"`).join(', ');
    await this.sendAnswer(
      item,
      answers.map((a) => a.trim()).join('\n'),
      `[The app: the person answered what you asked earlier, after that turn had ended: ${list}. Their answer follows, one line for each question.]`,
    );
    return false;
  }

  /** The person is looking at this agent (or none), or this thread. Seeing an item doesn't clear it. */
  setViewing(agentId: string | null, focused: boolean, threadId: string | null = null): void {
    this.viewing = { agentId, focused, threadId };
  }

  /** How many things wait on the person, for the badge: a row per thread (and the majordomo's error), once threads are in. */
  count(): number {
    return this.deps.threads ? this.deps.threads.waiting().length : this.waiting().length;
  }

  /**
   * The threads changed: the window hears (and where the messages whose links
   * changed sit now), and the person is notified of each thread with an ask
   * that newly waits on them, and of a new error of the majordomo's. An agent's
   * ask the majordomo just put to them counts as new: until then it waited on
   * the majordomo. Crew offers wait quietly, as their cards do (see reviewCrew).
   */
  private threadsChanged(messageIds: string[]): void {
    const { threads, hub } = this.deps;
    if (!threads || this.closed) return;
    const waiting = threads.waiting();
    hub.publish({ type: 'threads-changed', threads: threads.summaries(), waiting });
    if (messageIds.length) {
      const now = new Map(threads.messageThreads(messageIds).map((m) => [m.messageId, m]));
      // One whose links all went is told too, in no thread.
      const links = [...new Set(messageIds)].map(
        (messageId) =>
          now.get(messageId) ?? { messageId, threadIds: [], role: 'in' as const, askIds: [], under: null },
      );
      hub.publish({ type: 'thread-links-changed', links });
    }
    const before = this.threadsWaiting;
    this.threadsWaiting = waitingKeys(waiting);
    for (const row of waiting) {
      if (row.kind === 'error') {
        if (before.has(row.error.messageId) || this.isLookingAt(row.error.agentId)) continue;
        const name = this.deps.agents.get(row.error.agentId)?.name ?? 'The majordomo';
        this.notice(
          { title: `${name} hit an error`, body: oneLine(row.error.message, 200) },
          row.error.agentId,
        );
        continue;
      }
      const fresh = row.summary.asks.find(
        (a): a is Exclude<Ask, { kind: 'crew' }> =>
          a.waitsOn === 'papa' && a.kind !== 'crew' && !before.has(a.id),
      );
      if (!fresh) continue;
      const { thread } = row.summary;
      if (this.viewing.focused && this.viewing.threadId === thread.id) continue;
      const body =
        fresh.kind === 'question'
          ? plainText(fresh.question, 200)
          : fresh.questions?.length
            ? plainText(fresh.questions[0]!.question, 200)
            : `Wants to use ${fresh.tool}. Allow or deny it in the app.`;
      this.notice({ title: `${thread.title} waits on you`, body, threadId: thread.id });
    }
  }

  /** The decisions asked, open or closed (closed ones are kept), by id. */
  decisionsById(ids: string[]): Record<string, AskedDecision> {
    const by: Record<string, AskedDecision> = {};
    for (const id of ids) {
      const item = this.deps.repos.needsYou.get(id);
      if (item?.kind === 'decision') by[id] = { question: item.question, room: item.room };
    }
    return by;
  }

  /**
   * Clears a finished, error or decision item, or an agent's questions it no
   * longer waits on. Prompts and questions an agent waits on need an answer
   * instead. (A crew offer is kept through the threads service's dismiss.)
   */
  dismiss(id: string): void {
    const item = this.deps.repos.needsYou.get(id);
    if (!item || item.resolvedAt) return;
    const waitsOn = isAgentQuestions(item) ? this.isLive(item) : item.kind === 'permission';
    if (waitsOn || item.kind === 'question') {
      throw new Error('That needs an answer, not a dismissal.');
    }
    this.resolve([id]);
    // With nothing left unseen from it, its agent may be spare. (Not an old crew card's:
    // its agents were offered, and an offer now is the threads service's.)
    if (item.kind !== 'crew') this.reviewCrewOf(item.agentId, true);
  }

  /**
   * Asks the person a question for an agent, about `rooms` if any; resolves
   * with their answer. `messageId`: the asking call's card in the agent's chat.
   */
  ask(
    agentId: string,
    question: string,
    options?: string[],
    rooms?: RoomTag[],
    messageId?: string,
    issues?: IssueRef[],
  ): Promise<string> {
    const item = this.add(agentId, {
      kind: 'question',
      question,
      options: options?.length ? options : undefined,
      ...(rooms?.length ? { rooms } : {}),
      ...(messageId ? { messageId } : {}),
      ...(issues?.length ? { issues } : {}),
    });
    return new Promise((resolve) => this.answers.set(item.id, resolve));
  }

  answer(id: string, answer: string): void {
    const resolve = this.answers.get(id);
    const item = this.deps.repos.needsYou.get(id);
    if (!resolve || !item || item.resolvedAt) throw new Error('That question is no longer open.');
    this.answers.delete(id);
    this.deps.repos.needsYou.setAnswer(id, answer);
    this.resolve([id]);
    // Asked about these rooms, so the answer is about them.
    if (item.kind === 'question' && item.rooms?.length) {
      this.deps.repos.links.setAbout(
        id,
        item.rooms.map((r) => ({ roomId: r.id })),
      );
      publishLinks(this.deps, item.agentId, id);
    }
    resolve(answer);
  }

  close(): void {
    this.closed = true;
    // Cut off by the quit, as by a crash: what its reply was to ask still waits on the person.
    for (const agentId of [...this.coming.keys()]) this.endTurn(agentId);
    this.unsubscribe?.();
    this.unsubscribeThreads?.();
    if (this.timer) clearInterval(this.timer);
  }

  private handle(e: AppEvent): void {
    // Hours that ended early (or were turned off): the summary of what was held goes now.
    if (e.type === 'settings-changed') {
      if (e.key === 'notify.dnd') this.flushHeld();
      // The crew a room keeps follows its limit.
      if (e.key === 'rooms.issueLimit') void this.reviewCrew(true);
      return;
    }
    if (e.type === 'rooms-changed') {
      // A room's own limit changed: its crew may have changed. A room removed takes its offer with it.
      const changed = e.rooms.filter(
        (r) => this.roomLimits.has(r.id) && this.roomLimits.get(r.id) !== r.issueLimit,
      );
      this.noteLimits(e.rooms);
      for (const r of changed) void this.reviewCrew(true, r.id);
      for (const { roomId } of this.crewOffers())
        if (!e.rooms.some((r) => r.id === roomId)) void this.reviewCrew(false, roomId);
      return;
    }
    if (e.type === 'agents-changed') {
      // Made (by hand, say) or archived: an offer only narrows, so making one never brings one up.
      for (const { roomId } of this.crewOffers()) void this.reviewCrew(false, roomId);
      // An archived agent can't be answered any more.
      const gone = this.list().filter(
        (i) =>
          (isAgentQuestions(i) || (i.kind === 'done' && i.asks)) && !e.agents.some((a) => a.id === i.agentId),
      );
      this.resolve(gone.map((i) => i.id));
      return;
    }
    if (e.type === 'terminals-changed') {
      const open = new Set(e.terminals.map((t) => t.agentId));
      const closed = [...this.inTerminal].filter((id) => !open.has(id));
      const opened = [...open].filter((id) => !this.inTerminal.has(id));
      this.inTerminal = open;
      for (const id of closed) this.reviewCrewOf(id, true);
      for (const id of opened) this.reviewCrewOf(id, false);
      return;
    }
    // An answer from Needs-you joining the majordomo's queue or taken back off it: whether it's answered changes.
    if (e.type === 'queue-changed') {
      if (this.open().length) this.publish();
      return;
    }
    if (e.type === 'permission-resolved') {
      // Answered where it showed (cut off isn't answered: its ask stays, late).
      if (e.outcome !== 'cancelled') this.deps.threads?.closePrompt(e.requestId);
      const prompts = this.openFor(e.agentId, 'permission').filter((i) => i.requestId === e.requestId);
      if (e.outcome !== 'cancelled') return this.resolve(prompts.map((i) => i.id));
      // Cut off (its turn ended) isn't answered: its questions still wait on the person.
      const kept = prompts.filter(isAgentQuestions);
      this.resolve(prompts.filter((i) => !isAgentQuestions(i)).map((i) => i.id));
      for (const i of kept) this.keepQuestion(i);
      if (kept.length) this.publish();
      return;
    }
    // New work for an agent (a task handed out, or the person writing to it): archiving it
    // would cut that off, so it leaves the offer to archive it, now. Not the app's nudge to
    // carry on after background work: that's still the old task.
    if (e.type === 'message' && e.message.body.type === 'user' && e.message.body.from !== APP_SENDER) {
      const { agentId } = e.message;
      for (const { ask, roomId } of this.crewOffers()) {
        if (ask.agentIds.includes(agentId))
          this.offerCrew(
            roomId,
            ask.agentIds.filter((id) => id !== agentId),
            false,
          );
      }
      if (!e.message.body.from) this.wrote(e.message);
      return;
    }
    // One of theirs never went: the cards it had cleared are open again.
    if (e.type === 'message' && e.message.body.type === 'note' && e.message.body.unsent) {
      this.publish();
      return;
    }
    // A message of the person's was linked to a decision: an answer from its card (saved at last, or
    // never sent, which its card shows), or one the majordomo says is about it. What asks one is
    // published as it opens (openDecisions).
    if (e.type === 'links-changed') {
      if (e.links.some((l) => l.role === 'asks' || l.role === 'updates')) return;
      this.clearReplied(e.agentId);
      if (this.decisions().length) this.publish();
      return;
    }
    if (e.type !== 'agent-event') return;
    const { agentId, event } = e;
    switch (event.kind) {
      case 'permission_request': {
        // Asked again: the same questions from before its turn ended would be a second card.
        const again = event.questions && textOf(event.questions);
        this.resolve(
          this.openFor(agentId, 'permission')
            .filter((i) => isAgentQuestions(i) && textOf(i.questions) === again && !this.isLive(i))
            .map((i) => i.id),
          false,
        );
        this.add(agentId, {
          kind: 'permission',
          requestId: event.requestId,
          tool: event.tool,
          input: event.input,
          ...(event.title ? { title: event.title } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.plan ? { plan: true } : {}),
          ...(event.questions ? { questions: event.questions } : {}),
        });
        break;
      }
      case 'error':
        this.turnProblem(agentId, event.message);
        break;
      case 'status':
        // The session ended (stopped, crashed): nothing waits on its questions any more.
        if (event.status === 'stopped' || event.status === 'error') this.keepQuestions(agentId);
        break;
      case 'turn_end': {
        // Nor once the turn that asked them has ended.
        this.keepQuestions(agentId);
        if (turnFailed(event.result))
          this.turnProblem(agentId, event.text ?? 'The turn ended with an error.');
        // Interrupted or failed too: the plans or queued work it was to ask about still wait on the person.
        if (!this.endTurn(agentId) && event.result === 'success') this.finished(agentId);
        if (event.result === 'success') this.pastErrors(agentId);
        this.inHandChanged();
        break;
      }
    }
  }

  /**
   * The person wrote to an agent. One other than the majordomo is on one thing
   * at a time, so that replies to what it said or asked, and to the majordomo's
   * open decisions on the issue it's on. What a message from a card answers is
   * linked already (send). Tool prompts still need allowing or denying.
   */
  private wrote(m: ChatMessage): void {
    const { agents, repos } = this.deps;
    if (agents.get(m.agentId)?.role !== 'lead') {
      for (const i of this.open())
        if (i.agentId === m.agentId && (i.kind === 'done' || i.kind === 'error' || isAgentQuestions(i)))
          repos.links.add(m.id, 'answers', { decisionId: i.id });
      for (const id of this.lead?.decisionsOn(m.agentId) ?? [])
        repos.links.add(m.id, 'about', { decisionId: id });
    }
    const cleared = repos.links.cleared(m.id);
    const live = this.open().filter(
      (i): i is AgentQuestions => cleared.includes(i.id) && isAgentQuestions(i) && this.isLive(i),
    );
    repos.needsYou.resolve(cleared);
    this.publish();
    // Before the message goes to it: it can't read one while it waits on an answer.
    for (const i of live)
      agents.respondPermission(i.requestId, { behavior: 'deny', message: ANSWERED_IN_CHAT });
  }

  /** Closes the majordomo's finished item once a message of the person's is about what it said, as its chat dims it. */
  private clearReplied(agentId: string): void {
    const { agents, repos } = this.deps;
    if (agents.get(agentId)?.role !== 'lead') return;
    const done = this.openFor(agentId, 'done').flatMap((i) => {
      const m = i.messageId ? repos.messages.get(i.messageId) : undefined;
      return m ? [{ id: i.id, m }] : [];
    });
    if (!done.length) return;
    const replied = repliedInMajordomosChat(
      done.map((d) => d.m),
      { links: repos.links.forAgent(agentId), since: repos.links.since() },
      new Map(this.list().flatMap((i) => (i.kind === 'decision' ? [[i.id, i] as const] : []))),
    );
    this.resolve(done.filter((d) => replied.has(d.m.id)).map((d) => d.id));
  }

  /** The majordomo's errors are over once it has answered the person again. (Writing to any other agent clears its own.) */
  private pastErrors(agentId: string): void {
    const { agents } = this.deps;
    if (agents.get(agentId)?.role !== 'lead') return;
    const wroteAt = agents.lastFromPerson(agentId) ?? 0;
    this.resolve(
      this.openFor(agentId, 'error')
        .filter((i) => i.createdAt < wroteAt)
        .map((i) => i.id),
    );
  }

  /**
   * The agent's (the majordomo's) reply now under way leaves this decision to
   * the person. When it ends, a decision item linked to its message takes the
   * place of "finished", and stays until it's settled: looking at the chat, or
   * writing about something else, isn't deciding. Returns the item's id.
   */
  decisionComing(agentId: string, d: Decision, by: AskedBy = {}): string {
    const id = by.updates ?? randomUUID();
    // Several reports can arrive together and share one reply.
    this.coming.set(agentId, [...(this.coming.get(agentId) ?? []), { ...by, id, d, raisedAt: Date.now() }]);
    return id;
  }

  /** What the agent's reply under way leaves to the person so far, each once, as last asked. */
  decisionsComing(agentId: string): Array<Decision & { id: string }> {
    const by = new Map((this.coming.get(agentId) ?? []).map((c) => [c.id, { ...c.d, id: c.id }]));
    return [...by.values()];
  }

  /**
   * Whether the agent's reply under way leaves the person a decision (one
   * asked again counts) that one of these messages of its own asks, or, given
   * a room, about that room: what it asked that was seen to meanwhile, or
   * settled, doesn't. LeadService.stopCheck.
   */
  hasDecisionComing(agentId: string, by: { messageIds?: ReadonlySet<string>; roomId?: string }): boolean {
    return (this.coming.get(agentId) ?? []).some(
      (c) =>
        ((c.messageId !== undefined && by.messageIds?.has(c.messageId)) ||
          (by.roomId !== undefined && c.d.room?.id === by.roomId)) &&
        this.stillAsks(c),
    );
  }

  /** Whether what the reply asked is still to be asked: not seen to before it ended, nor settled. */
  private stillAsks({ d, id, updates, moot }: Coming): boolean {
    return !moot?.() && !this.lead?.settled(updates ? { ...d, id } : d);
  }

  /** The open decisions, all agents'. */
  decisions(): DecisionItem[] {
    return this.open().filter((i): i is DecisionItem => i.kind === 'decision');
  }

  /**
   * Closes decisions the majordomo passed the person's answer on for. If they
   * wrote it (`wroteAt`) once its reply under way had asked again, that's made
   * too; words from before that don't answer what it asks now. One not open yet
   * isn't asked at all: they answered the agent that asked it.
   */
  decided(ids: string[], wroteAt: number): void {
    const made = this.decisions().filter((i) => ids.includes(i.id));
    const unasked = new Set(ids.filter((id) => !made.some((i) => i.id === id)));
    for (const [agentId, coming] of this.coming)
      this.coming.set(
        agentId,
        coming.filter(
          (c) =>
            !unasked.has(c.id) &&
            (c.raisedAt > wroteAt || !made.some((i) => i.id === c.id || this.asksAgain(i, c.d))),
        ),
      );
    this.resolve(ids);
  }

  /**
   * Work in the rooms may have changed: closes decisions whose question moved on
   * (LeadService.decisionSettled), and those the person answered stop or start
   * waiting on them, as work on them ended or began. One that comes back only
   * because work stopped doesn't notify: the majordomo reports on that itself.
   */
  settleDecisions(): void {
    const lead = this.lead;
    if (!lead || this.closed) return;
    this.deps.threads?.settleMoot();
    this.resolve(
      this.decisions()
        .filter((i) => lead.settled(i))
        .map((i) => i.id),
    );
    this.inHandChanged();
  }

  /** Publishes if what's in hand has changed since the list last was. */
  private inHandChanged(): void {
    if (this.inHandNow(this.list()) !== this.inHand) this.publish();
    // Once all that hear of the turn's end have: LeadService may be about to
    // pass it on, and the majordomo to settle the question from it.
    if (this.unheard.size) queueMicrotask(() => this.notifyUnheard());
  }

  /** Notifies of what opened in hand (see unheard) and now waits on the person. */
  private notifyUnheard(): void {
    if (this.closed) return;
    const open = new Set(this.decisions().map((i) => i.id));
    for (const id of this.unheard) if (!open.has(id)) this.unheard.delete(id);
    const item = this.waiting().find((i) => this.unheard.has(i.id));
    if (!item) return;
    for (const { id } of this.waiting()) this.unheard.delete(id);
    this.ping(item);
  }

  private inHandNow(items: NeedsYouItem[]): string {
    return items.flatMap((i) => (waitsOnPerson(i) ? [] : [i.id])).join();
  }

  /** The turn ended (`stored`: its end is in the transcript): opens what it left to the person, if anything (true). */
  private endTurn(agentId: string, stored = false): boolean {
    const decisions = this.coming.get(agentId);
    this.coming.delete(agentId);
    // Before what it asks is linked: that's asked of the person, not a reply of theirs.
    this.doneUpTo.set(agentId, this.deps.repos.links.lastSeq());
    return !!decisions && this.openDecisions(agentId, decisions, stored);
  }

  /**
   * Opens what the reply that just ended left to the person, linked to its
   * message. One asked again keeps its item, so what they said about it stays
   * with it. Notifies only about what newly waits on them. False: all of it was
   * settled already.
   */
  private openDecisions(agentId: string, decisions: Coming[], stored: boolean): boolean {
    const { needsYou, links, messages } = this.deps.repos;
    const reply = messages.thisTurn(agentId, stored);
    // tell_papa's own message, else (plans and queued work the app marked) the reply's
    // latest about the room, else the report or the app's message that raised it.
    const aboutRoom = (id: string) =>
      reply.findLast((m) => m.body.type === 'assistant' && m.body.roomId === id)?.id;
    const messageOf = ({ d, messageId, raisedBy }: Coming) =>
      messageId ?? (d.room ? aboutRoom(d.room.id) : undefined) ?? raisedBy;
    const asked = decisions.filter(
      (c, n) =>
        this.stillAsks(c) &&
        // What the app raised, the majordomo's own message on it stands in for.
        !decisions
          .slice(n + 1)
          .some((later) => this.sameAsk(c.d, later.d) || (!c.messageId && later.id === c.id)),
    );
    if (!asked.length) return false;
    // The reply's "finished" would say the same.
    this.resolve(
      this.openFor(agentId, 'done').flatMap((i) => (this.withReply(i).asks ? [] : [i.id])),
      false,
    );
    const answered = this.answeredAt(this.decisions());
    const fresh: NeedsYouItem[] = [];
    const linked = new Set<string>();
    for (const c of asked) {
      const open = this.decisions();
      const last = open.find((i) => i.id !== c.id && this.sameAsk(i, c.d));
      const again = open.find((i) => i.id === c.id) ?? open.find((i) => this.asksAgain(i, c.d));
      let id: string;
      // Other queued work than the room's last ask: this takes its place.
      if (last && last !== again) this.resolve([last.id], false);
      if (again) {
        id = again.id;
        // A plan with no issue is named by its task, and a follow-up's task is the follow-up question.
        const question = c.d.plan && !c.d.issue ? again.question : c.d.question;
        needsYou.update(id, agentId, { kind: 'decision', ...c.d, question });
        if (answered.has(id)) fresh.push(needsYou.get(id) as NeedsYouItem);
      } else {
        // One to ask again that closed meanwhile (the person dismissed it) is a new one.
        const item = needsYou.add(
          agentId,
          { kind: 'decision', ...c.d },
          needsYou.get(c.id) ? undefined : c.id,
        );
        id = item.id;
        if (!last) fresh.push(item);
      }
      const messageId = messageOf(c);
      if (messageId) {
        links.add(messageId, again ? 'updates' : 'asks', { decisionId: id });
        linked.add(messageId);
      }
      // Whichever of the reply's asks this one stands in for, what they wrote replies to it.
      for (const reply of decisions.flatMap((o) => (o.id === c.id && o.replies?.()) || [])) {
        links.renew(reply, 'about', { decisionId: id });
        if (fresh.some((i) => i.id === id)) this.unheard.add(id);
      }
    }
    // First what's open now, so a message never shows as asking something closed.
    this.publish();
    for (const id of linked) publishLinks(this.deps, agentId, id);
    // Not about one their answer, still on its way, has put in hand again.
    const waiting = new Set(this.waiting().map((i) => i.id));
    const first = fresh.find((i) => waiting.has(i.id));
    for (const id of waiting) this.unheard.delete(id);
    if (first) this.ping(first);
    return true;
  }

  /**
   * Whether two of the app's own asks are one: about queued work, a room has
   * one (what's next there); a plan has one, whichever of its hand-outs raised
   * it. The majordomo's questions are each their own, unless it says otherwise.
   */
  private sameAsk(a: Decision, b: Decision): boolean {
    if (a.room?.id !== b.room?.id) return false;
    if (a.queuedId && b.queuedId) return true;
    const planned = (d: Decision) => {
      if (!d.plan || !d.handOut) return undefined;
      const f = this.deps.repos.delegations.get(d.handOut);
      return f && (f.issue || f.draft) ? inFlightKey(f) : d.handOut;
    };
    const key = planned(a);
    return key !== undefined && key === planned(b);
  }

  /** Whether the app asks the open decision again: the same item then. Other queued work in the room is another. */
  private asksAgain(open: Decision, d: Decision): boolean {
    return this.sameAsk(open, d) && (!d.queuedId || open.queuedId === d.queuedId);
  }

  /** Plans items, from before decisions: each a decision about no room now. */
  private convertPlans(): void {
    for (const i of this.deps.repos.needsYou.open()) {
      // Stored as it was: the kind is gone from the types.
      const p = i as unknown as { kind: string; task: string; id: string; agentId: string };
      if (p.kind !== 'plans') continue;
      this.deps.repos.needsYou.update(p.id, p.agentId, {
        kind: 'decision',
        plan: true,
        room: null,
        question: `Choose a plan for: ${cut(p.task, 300)}`,
      });
    }
  }

  /**
   * Leaves handed-out work to the majordomo, starts offering to archive agents
   * rooms can spare, and checks every room now (as on startup). LeadService
   * comes after this service, so it's wired in here.
   */
  watchLead(lead: LeadWatch): Promise<void> {
    this.lead = lead;
    this.noteLimits(lead.rooms());
    return this.reviewCrew(true);
  }

  /**
   * Checks a room's agents (every room's, without one) against its crew, for
   * the ask offering to archive the ones it can spare (LeadService.spareIn):
   * as many as it has over its crew, clean worktrees first, then the least
   * recently used, leaving out any with something the person hasn't seen yet
   * (a prompt, question, error or reply). One ask per room, in its crew
   * thread. `open`: it may raise the ask or add to it (an issue done or
   * released, a turn or background work ending, a terminal closing, a limit
   * changing, startup). Otherwise it only narrows or closes one (new work, an
   * agent made or archived, a room removed), so making an agent by hand never
   * brings one up. After the person keeps them, it doesn't come back until an
   * agent not among those kept is spare.
   */
  async reviewCrew(open: boolean, roomId?: string): Promise<void> {
    const crew = this.lead;
    if (!crew || !this.deps.threads || this.closed) return;
    const ids = roomId
      ? [roomId]
      : [...new Set([...crew.rooms().map((r) => r.id), ...this.crewOffers().map((o) => o.roomId)])];
    await Promise.all(ids.map((id) => this.reviewRoom(crew, id, open)));
  }

  /** reviewCrew for the agent's room. */
  reviewCrewOf(agentId: string, open: boolean): void {
    const roomId = this.deps.agents.get(agentId)?.roomId;
    if (roomId) void this.reviewCrew(open, roomId);
  }

  private async reviewRoom(crew: LeadWatch, roomId: string, open: boolean): Promise<void> {
    if (open) this.crewOpening.add(roomId);
    if (!this.crewOpening.has(roomId)) {
      // Only narrowing (and no review that may open one is under way): the offer's agents
      // still spare, in its order, with no need to check worktrees again.
      const current = this.crewOffers().find((o) => o.roomId === roomId)?.ask;
      if (!current) return;
      const keep = this.spare(crew, roomId).flatMap((g) =>
        current.agentIds.filter((id) => g.agents.some((a) => a.id === id)).slice(0, g.surplus),
      );
      this.offerCrew(
        roomId,
        current.agentIds.filter((id) => keep.includes(id)),
        false,
      );
      return;
    }
    const review = (this.crewReviews.get(roomId) ?? 0) + 1;
    this.crewReviews.set(roomId, review);
    const dirty = new Set<string>();
    const checked = new Set<string>();
    await Promise.all(
      this.spare(crew, roomId)
        .flatMap((g) => g.agents)
        .map(async (a) => {
          const files = await agentUncommitted(a).catch(() => null);
          if (files?.length !== 0) dirty.add(a.id);
          checked.add(a.id);
        }),
    );
    if (this.crewReviews.get(roomId) !== review) return;
    const opening = this.crewOpening.delete(roomId);
    // Checked again: any given work meanwhile drop out, and any spare only now wait for the next review.
    const offer = this.spare(crew, roomId).flatMap((g) =>
      g.agents
        .filter((a) => checked.has(a.id))
        // Stable: least recently used first among the clean ones, then the rest.
        .sort((x, y) => Number(dirty.has(x.id)) - Number(dirty.has(y.id)))
        .slice(0, g.surplus)
        .map((a) => a.id),
    );
    this.offerCrew(roomId, offer, opening);
  }

  /** The room's spare agents, by engine, without those with something the person hasn't seen. */
  private spare(crew: LeadWatch, roomId: string): Array<{ surplus: number; agents: Agent[] }> {
    const unseen = new Set(this.open().flatMap((i) => (UNSEEN.has(i.kind) ? [i.agentId] : [])));
    return crew.spare(roomId).map((g) => ({ ...g, agents: g.agents.filter((a) => !unseen.has(a.id)) }));
  }

  /**
   * Raises, narrows or withdraws the room's offer of these agents, in its crew
   * thread. Without `open`, only narrows it. It's the app's, not an agent's.
   */
  private offerCrew(roomId: string, agentIds: string[], open: boolean): void {
    const { threads } = this.deps;
    if (!threads) return;
    const current = this.crewOffers().find((o) => o.roomId === roomId)?.ask;
    const room = this.lead?.rooms().find((r) => r.id === roomId);
    const ids = !room ? [] : open ? agentIds : agentIds.filter((id) => current?.agentIds.includes(id));
    if (!ids.length) {
      // Its agents all went (or its room did): it no longer applies, and the person never chose.
      if (current) threads.withdraw(current.id);
      return;
    }
    // The same ask, narrowed or added to: one card, not notified again. Unchanged, it changes nothing.
    if (current) {
      threads.update(current.id, { kind: 'crew', agentIds: ids });
      return;
    }
    const thread = threads.crew(roomId);
    if (ids.every((id) => lastKept(threads, thread.id).includes(id))) return;
    threads.raise(APP_SENDER, thread.id, { kind: 'crew', agentIds: ids });
  }

  /** The rooms' open crew offers: one per room, in its crew thread. */
  private crewOffers(): Array<{ ask: CrewAsk; roomId: string }> {
    const { threads } = this.deps;
    if (!threads) return [];
    return threads.openAsks().flatMap((ask) => {
      if (ask.kind !== 'crew') return [];
      const roomId = threads.get(ask.threadId)?.roomId;
      return roomId ? [{ ask, roomId }] : [];
    });
  }

  private noteLimits(rooms: Room[]): void {
    this.roomLimits = new Map(rooms.map((r) => [r.id, r.issueLimit]));
  }

  /** Nothing waits on the agent's open questions any more, but the person can still answer them. */
  private keepQuestions(agentId: string): void {
    const open = this.open().filter((i) => i.agentId === agentId && this.keepQuestion(i));
    if (open.length) this.publish();
    for (const q of open) {
      const reply = this.answers.get(q.id);
      this.answers.delete(q.id);
      reply?.(noAnswer(q.id));
    }
  }

  /**
   * A question of the majordomo's that nothing waits on any more becomes a
   * decision, keeping its item: its next turns see it listed, and close it when
   * they pass on the person's answer. About no issue: the question outlives
   * whatever work it was about. Another agent's stays as it is (late). Returns
   * whether it became one.
   */
  private keepQuestion(i: NeedsYouItem): boolean {
    const { needsYou, links, agents } = this.deps.repos;
    const question =
      i.kind === 'question'
        ? withOptions(i.question, i.options)
        : isAgentQuestions(i) && agents.get(i.agentId)?.role === 'lead'
          ? i.questions
              .map((q) =>
                withOptions(
                  q.question,
                  q.options.map((o) => o.label),
                ),
              )
              .join('\n')
          : undefined;
    if (question === undefined) return false;
    const rooms = (i.kind === 'question' && i.rooms) || [];
    needsYou.update(i.id, i.agentId, {
      kind: 'decision',
      room: (rooms.length === 1 && rooms[0]) || null,
      question,
    });
    if (i.kind === 'question' && i.messageId) links.add(i.messageId, 'asks', { decisionId: i.id });
    return true;
  }

  /** The agent's turn ended well: it waits on the person, unless the majordomo hears of it. */
  private finished(agentId: string): void {
    if (this.handedOut(agentId) || this.onlyTookNote(agentId)) return;
    // What it said in an earlier turn isn't what it finished with.
    const reply = this.deps.repos.messages.thisTurn(agentId).findLast((m) => m.body.type === 'assistant');
    const payload = { kind: 'done' as const, ...(reply ? { messageId: reply.id } : {}) };
    const asksNow = this.withReply({ ...payload, id: '', agentId, createdAt: 0, resolvedAt: null }).asks;
    // They're reading it as it finishes: only what it needs from them stays.
    if (this.isLookingAt(agentId) && !asksNow) return;
    // One "finished" per agent: the newest replaces the last, unless that still needs an answer to something else.
    this.resolve(
      this.openFor(agentId, 'done').flatMap((i) => {
        const { asks } = this.withReply(i);
        return !asks || asks === asksNow ? [i.id] : [];
      }),
      false,
    );
    this.add(agentId, payload);
  }

  /**
   * Whether the agent's (the majordomo's) turn was only about what the person
   * already has (SendOptions.quiet), with nothing from it for them (tell_papa).
   */
  private onlyTookNote(agentId: string): boolean {
    const turn = this.deps.repos.messages.thisTurn(agentId);
    const sent = turn.flatMap((m) => (m.body.type === 'user' ? [m.body] : []));
    return (
      sent.length > 0 &&
      sent.every((b) => b.quiet) &&
      !turn.some((m) => m.body.type === 'assistant' && m.body.roomId)
    );
  }

  private turnProblem(agentId: string, message: string): void {
    if (this.handedOut(agentId)) return;
    // An error usually arrives twice (the error, then the turn ending with it): notify once.
    const prev = this.openFor(agentId, 'error');
    const now = Date.now();
    const repeat = prev.length > 0 && now - (this.erredAt.get(agentId) ?? 0) < 5_000;
    this.erredAt.set(agentId, now);
    const payload = { kind: 'error' as const, message: message.trim() };
    // Their reply to one that never went is on its card, to send again: that card stays, with the new error.
    const unsent = this.deps.repos.links.unsentAnswers();
    const kept = prev.find((i) => unsent.has(i.id));
    this.resolve(
      prev.flatMap((i) => (i === kept ? [] : [i.id])),
      false,
    );
    if (!kept) {
      this.add(agentId, payload, !repeat);
      return;
    }
    this.deps.repos.needsYou.update(kept.id, agentId, payload);
    this.publish();
    if (!repeat) this.ping({ ...kept, ...payload });
  }

  /** Work from the majordomo, which hears how it goes and tells the person. */
  private handedOut(agentId: string): boolean {
    return this.lead?.hears(agentId) ?? false;
  }

  private isLookingAt(agentId: string): boolean {
    return this.viewing.focused && this.viewing.agentId === agentId;
  }

  private openFor<K extends NeedsYouItem['kind']>(
    agentId: string,
    kind: K,
  ): Array<NeedsYouItem & { kind: K }> {
    return this.open().filter(
      (i): i is NeedsYouItem & { kind: K } => i.agentId === agentId && i.kind === kind,
    );
  }

  private add(agentId: string, payload: NeedsYouPayload, ping = true): NeedsYouItem {
    const item = this.deps.repos.needsYou.add(agentId, payload);
    this.publish();
    if (ping) this.ping(item);
    return item;
  }

  private resolve(ids: string[], publish = true): void {
    if (ids.length === 0) return;
    if (this.deps.repos.needsYou.resolve(ids) > 0 && publish) this.publish();
  }

  private publish(): void {
    const items = this.list();
    this.inHand = this.inHandNow(items);
    this.deps.hub.publish({ type: 'needs-you-changed', items });
  }

  private ping(item: NeedsYouItem): void {
    if (this.closed) return;
    // Looking right at it: the chat shows it already.
    if (this.isLookingAt(item.agentId)) return;
    const name = this.deps.agents.get(item.agentId)?.name ?? 'An agent';
    this.notice(this.noticeFor(item, name), item.agentId);
  }

  /** Shows a notice, unless do-not-disturb holds it back (one summary follows). */
  private notice(notice: Notice, agentId?: string): void {
    if (this.closed) return;
    if (inDoNotDisturb(this.deps.dnd(), this.now())) {
      this.held++;
      return;
    }
    this.deps.notify({ ...notice, ...(agentId ? { agentId } : {}) });
  }

  private noticeFor(item: NeedsYouItem, name: string): Notice {
    switch (item.kind) {
      case 'permission':
        if (item.questions) {
          return { title: `${name} has a question`, body: plainText(item.questions[0]!.question, 200) };
        }
        return {
          title: `${name} needs you`,
          body: `Wants to use ${item.tool}. Allow or deny it in the app.`,
        };
      case 'question':
        return { title: `${name} has a question`, body: plainText(item.question, 200) };
      case 'error':
        return { title: `${name} hit an error`, body: oneLine(item.message, 200) };
      case 'done': {
        const { asks, summary } = this.withReply(item);
        return asks
          ? { title: `${name} needs an answer`, body: plainText(asks, 200) }
          : { title: `${name} finished`, body: plainText(summary ?? 'Finished.', 200) };
      }
      case 'decision':
        return {
          title: item.room ? `${item.room.name} waits on you` : `${name} waits on you`,
          body: plainText(item.question, 200),
        };
      case 'crew':
        return { title: `${item.room.name} has agents to spare`, body: 'Archive the ones it doesn’t need?' };
    }
  }

  /** Do-not-disturb ended: one summary for everything held back. */
  private flushHeld(): void {
    if (this.held === 0 || inDoNotDisturb(this.deps.dnd(), this.now())) return;
    const open = this.count();
    this.held = 0;
    if (open === 0) return;
    this.deps.notify({
      title: 'Two Maggots Estate',
      body: `${open} thing${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} you.`,
    });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/** The agents of the room's latest crew offer the person kept: no new offer until another is spare. */
function lastKept(threads: IThreadService, crewThreadId: string): string[] {
  let last: CrewAsk | undefined;
  for (const a of threads.history(crewThreadId).asks) {
    // Oldest first, so a tie goes to the later one.
    if (a.kind === 'crew' && a.kept && a.resolvedAt !== null && a.resolvedAt >= (last?.resolvedAt ?? 0))
      last = a;
  }
  return last?.agentIds ?? [];
}

/** What waits on the person, by key: each ask's id, and the error's message. */
function waitingKeys(rows: NeedsYouRow[]): Set<string> {
  return new Set(
    rows.flatMap((r) =>
      r.kind === 'error'
        ? [r.error.messageId]
        : r.summary.asks.filter((a) => a.waitsOn === 'papa').map((a) => a.id),
    ),
  );
}
