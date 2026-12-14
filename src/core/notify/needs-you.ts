// Needs-you (BUILD_SPEC phase 4): everything waiting on the person, in one
// list backed by the `needs_you` table. Items come from the agents' events:
// permission prompts, the majordomo's questions and the decisions its replies
// leave to the person, errors and finished turns.
// New items raise a notification, except during do-not-disturb hours, when
// they wait silently and one summary follows when the hours end.
//
// Kept quiet on purpose: no "finished" item for an agent the person is looking
// at, and none (nor errors) for work the majordomo handed out, including what a
// worker does after its task ended: the majordomo hears about those itself
// (LeadService.hears) and reports back.
//
// It also offers, one card per room, to archive the agents a room has beyond
// its crew (LeadService.spareIn), without a notification: see reviewCrew.

import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';
import { agentUncommitted } from '../rooms/worktrees';
import type { AppEvent } from '../../shared/ipc';
import type {
  Agent,
  AskedDecision,
  ChatMessage,
  Decision,
  DoNotDisturb,
  IssueRef,
  NeedsYouItem,
  NeedsYouPayload,
  Room,
  RoomTag,
} from '../../shared/models';
import { inDoNotDisturb } from '../../shared/settings';
import { turnFailed } from '../../shared/agent-events';
import { plainText } from './plain-text';

/** What a question gets when its turn ends unanswered. */
const NO_ANSWER = "The person didn't answer before the turn ended.";

/** A notification to show. Clicking it should open `agentId`, if set. */
export interface Notice {
  title: string;
  body: string;
  agentId?: string;
}

/** Text on one line, cut to `n` characters (error messages: they aren't Markdown). */
const oneLine = (t: string, n: number) => cut(t.replace(/\s+/g, ' '), n);

/** Shortens stored text, keeping its lines and Markdown (the panel shows it formatted). */
const cut = (t: string, n: number) => {
  const s = t.trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

type CrewItem = NeedsYouItem & { kind: 'crew' };
type DecisionItem = NeedsYouItem & { kind: 'decision' };

/** What this service needs from LeadService (made after it): for reviewCrew, and for handed-out work. */
export interface LeadWatch {
  rooms: () => Room[];
  /** LeadService.spareIn. */
  spare: (roomId: string) => Array<{ surplus: number; agents: Agent[] }>;
  /** LeadService.hears. */
  hears: (agentId: string) => boolean;
  /** LeadService.decisionSettled. */
  settled: (d: Decision) => boolean;
}

/** A decision a reply under way leaves to the person, with the message that raised it if the app did. */
interface Coming {
  d: Decision;
  raisedBy?: string;
}

/** Kinds that show the person hasn't seen what an agent said or asked yet. */
const UNSEEN: ReadonlySet<NeedsYouItem['kind']> = new Set(['permission', 'question', 'error', 'done']);

export class NeedsYouService {
  private viewing: { agentId: string | null; focused: boolean } = { agentId: null, focused: false };
  private answers = new Map<string, (answer: string) => void>();
  /** Notifications held back during do-not-disturb. */
  private held = 0;
  /** Per agent (the majordomo), the decisions its reply under way leaves to the person. */
  private coming = new Map<string, Coming[]>();
  /** When each agent's last turn ended: a reply from before isn't the one asking. */
  private turnEnded = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lead: LeadWatch | undefined;
  /** Closed (the app is quitting): what agents do as they stop isn't kept. */
  private closed = false;
  private readonly unsubscribe: () => void;
  /** Per room, the latest crew review: an earlier one still checking worktrees gives way to it. */
  private crewReviews = new Map<string, number>();
  /** Rooms whose crew review may open an offer: kept until a review gets to the end. */
  private crewOpening = new Set<string>();
  /** Agents with a terminal open, to tell when one closes. */
  private inTerminal = new Set<string>();
  /** Each room's own limit, to tell when one changes. */
  private roomLimits = new Map<string, number | null>();

  constructor(
    private readonly deps: {
      repos: Repos;
      hub: EventHub;
      agents: AgentManager;
      notify: (notice: Notice) => void;
      /** Do-not-disturb hours, from the person's settings. */
      dnd: () => DoNotDisturb;
      now?: () => Date;
    },
  ) {
    // Nothing is live after a restart: open prompts and questions can't be answered any more.
    const stale = deps.repos.needsYou.open().filter((i) => i.kind === 'permission' || i.kind === 'question');
    deps.repos.needsYou.resolve(stale.map((i) => i.id));
    this.convertPlans();
    this.unsubscribe = deps.hub.subscribe((e) => this.handle(e));
    deps.agents.onTurnEnd((agentId) => {
      if (this.closed) return;
      // A reply that ended without a turn_end event (its session crashed or stopped):
      // what it was to ask still waits on the person.
      this.endTurn(agentId);
      // A turn outside a task (the person's chat with it, or one it starts itself after a task).
      // A task handed out ends later, when LeadService closes it (after any background work),
      // and that reviews it again.
      this.reviewCrewOf(agentId, true);
    });
    this.timer = setInterval(() => this.flushHeld(), 60_000);
    this.timer.unref?.();
  }

  /** What's open, as the person sees it: each decision with its message and when they answered it. */
  list(): NeedsYouItem[] {
    const items = this.open();
    const decisions = items.filter((i): i is DecisionItem => i.kind === 'decision');
    if (!decisions.length) return items;
    const answered = this.answeredAt(decisions);
    const unsent = this.unsentAnswers(decisions);
    return items.map((i) => {
      if (i.kind !== 'decision') return i;
      const m = i.messageId ? this.deps.repos.messages.get(i.messageId) : undefined;
      const at = answered.get(i.id);
      const lost = unsent.get(i.id);
      const lostBody = lost?.body.type === 'note' && lost.body.unsent ? lost.body : undefined;
      return {
        ...i,
        // The majordomo's message, or the report or app's message that raised it.
        ...(m && (m.body.type === 'assistant' || (m.body.type === 'user' && m.body.from))
          ? { message: { text: m.body.text, createdAt: m.createdAt } }
          : {}),
        ...(at !== undefined ? { answeredAt: at } : {}),
        // Not if they've answered again since.
        ...(lost && lostBody?.unsent && (at === undefined || at < lost.createdAt)
          ? { unsent: { text: lostBody.text, reason: lostBody.unsent.reason, createdAt: lost.createdAt } }
          : {}),
      };
    });
  }

  /** The person's latest answer to each decision that never went, by decision. */
  private unsentAnswers(decisions: DecisionItem[]): Map<string, ChatMessage> {
    const out = new Map<string, ChatMessage>();
    for (const agentId of new Set(decisions.map((d) => d.agentId))) {
      const since = Math.min(...decisions.filter((d) => d.agentId === agentId).map((d) => d.createdAt));
      for (const [id, m] of this.deps.repos.messages.unsentAnswers(agentId, since)) out.set(id, m);
    }
    return out;
  }

  /** What's open, as stored. */
  private open(): NeedsYouItem[] {
    return this.deps.repos.needsYou.open();
  }

  /**
   * When the person last answered each decision from Needs-you (when they
   * wrote it): delivered to the majordomo, or still in its queue.
   */
  private answeredAt(decisions: DecisionItem[]): Map<string, number> {
    const at = new Map<string, number>();
    for (const agentId of new Set(decisions.map((d) => d.agentId))) {
      const since = Math.min(...decisions.filter((d) => d.agentId === agentId).map((d) => d.createdAt));
      for (const [id, t] of this.deps.repos.messages.answeredAt(agentId, since)) at.set(id, t);
      for (const q of this.deps.agents.queued(agentId))
        if (q.answering) at.set(q.answering, Math.max(at.get(q.answering) ?? 0, q.queuedAt));
    }
    return at;
  }

  /**
   * The person's answer to a decision, typed in Needs-you: it goes to the
   * majordomo as their own message, waiting its turn in its queue like one
   * typed in the chat. Saved as they wrote it, with the decision's id; the
   * majordomo is told which decision it answers apart from their words, so the
   * question can't count as their words when it closes it (decided). It stays
   * open until the majordomo closes it, since the answer may not settle it.
   */
  async reply(id: string, text: string): Promise<void> {
    const item = this.deps.repos.needsYou.get(id);
    if (!item || item.kind !== 'decision' || item.resolvedAt)
      throw new Error('That decision is no longer open, so your answer wasn’t sent.');
    const answer = text.trim();
    if (!answer) throw new Error('Write your answer first.');
    // Its current name: the room may have been renamed since.
    const room = item.room && (this.deps.repos.rooms.get(item.room.id)?.name ?? item.room.name);
    const about = room ? ` about ${room}` : '';
    await this.deps.agents.send(item.agentId, answer, {
      answering: id,
      preface: `[The app: the person answered this from Needs-you. It's their answer to decision ${id}${about}: "${item.question}". Their words follow, as they wrote them.]`,
    });
    this.publish();
  }

  /** The person is looking at this agent (or none): its finished/error items are seen. */
  setViewing(agentId: string | null, focused: boolean): void {
    this.viewing = { agentId, focused };
    if (agentId && focused) this.seen(agentId);
  }

  /** The decisions asked, open or closed (closed ones are kept), by id. */
  decisionsById(ids: string[]): Record<string, AskedDecision> {
    const by: Record<string, AskedDecision> = {};
    for (const id of ids) {
      const item = this.deps.repos.needsYou.get(id);
      if (item?.kind === 'decision')
        by[id] = { question: item.question, room: item.room, messageId: item.messageId };
    }
    return by;
  }

  /**
   * Clears a finished, error or decision item, or keeps a crew's agents (no new
   * offer until another is spare). Prompts and questions need an answer instead.
   */
  dismiss(id: string): void {
    const item = this.deps.repos.needsYou.get(id);
    if (!item || item.resolvedAt) return;
    if (item.kind === 'permission' || item.kind === 'question') {
      throw new Error('That needs an answer, not a dismissal.');
    }
    if (item.kind === 'crew') {
      this.deps.repos.needsYou.update(item.id, item.agentId, {
        kind: 'crew',
        room: item.room,
        agentIds: item.agentIds,
        kept: true,
      });
    }
    this.resolve([id]);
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
    resolve(answer);
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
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
      for (const i of this.crewItems())
        if (!e.rooms.some((r) => r.id === i.room.id)) void this.reviewCrew(false, i.room.id);
      return;
    }
    if (e.type === 'agents-changed') {
      // Made (by hand, say) or archived: an offer only narrows, so making one never brings one up.
      for (const id of new Set(this.crewItems().map((i) => i.room.id))) void this.reviewCrew(false, id);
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
    // An answer from Needs-you joining the majordomo's queue or taken back off it: when it was answered changes.
    if (e.type === 'queue-changed') {
      if (this.decisions().length) this.publish();
      return;
    }
    if (e.type === 'permission-resolved') {
      this.resolve(
        this.openFor(e.agentId, 'permission')
          .filter((i) => i.requestId === e.requestId)
          .map((i) => i.id),
      );
      return;
    }
    // New work for an agent (a task handed out, or the person writing to it): archiving it
    // would cut that off, so it leaves the offer to archive it, now. Not the app's nudge to
    // carry on after background work: that's still the old task.
    if (e.type === 'message' && e.message.body.type === 'user' && e.message.body.from !== APP_SENDER) {
      const { agentId } = e.message;
      for (const item of this.crewItems()) {
        if (item.agentIds.includes(agentId))
          this.offerCrew(
            item.room.id,
            item.agentIds.filter((id) => id !== agentId),
            false,
          );
      }
      // A queued answer, saved at last: it left the queue (queue-changed) before it was saved.
      if (e.message.body.answering && this.decisions().length) this.publish();
    }
    // A queued answer that couldn't be sent: its card shows it.
    if (e.type === 'message' && e.message.body.type === 'note' && e.message.body.unsent?.answering) {
      if (this.decisions().length) this.publish();
      return;
    }
    if (e.type !== 'agent-event') return;
    const { agentId, event } = e;
    switch (event.kind) {
      case 'permission_request':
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
      case 'error':
        this.turnProblem(agentId, event.message);
        break;
      case 'status':
        // The session ended (stopped, crashed): so did any question it was waiting on.
        if (event.status === 'stopped' || event.status === 'error') this.dropQuestions(agentId);
        break;
      case 'turn_end': {
        // A question can't outlive the turn that asked it.
        this.dropQuestions(agentId);
        if (turnFailed(event.result))
          this.turnProblem(agentId, event.text ?? 'The turn ended with an error.');
        // Interrupted or failed too: the plans or queued work it was to ask about still wait on the person.
        if (!this.endTurn(agentId) && event.result === 'success') this.finished(agentId);
        break;
      }
    }
  }

  /**
   * The agent's (the majordomo's) reply now under way leaves this decision to
   * the person. When it ends, a decision item pointing at it takes the place of
   * "finished", and stays until it's settled: looking at the chat, or writing
   * about something else, isn't deciding.
   */
  decisionComing(agentId: string, d: Decision, raisedBy?: string): void {
    // Several reports can arrive together and share one reply.
    this.coming.set(agentId, [...(this.coming.get(agentId) ?? []), { d, raisedBy }]);
  }

  /** The open decisions, all agents'. */
  decisions(): DecisionItem[] {
    return this.open().filter((i): i is DecisionItem => i.kind === 'decision');
  }

  /** Closes decisions the majordomo passed the person's answer on for. */
  decided(ids: string[]): void {
    this.resolve(ids);
  }

  /** Closes decisions whose question moved on (LeadService.decisionSettled). */
  settleDecisions(): void {
    const lead = this.lead;
    if (!lead || this.closed) return;
    this.resolve(
      this.decisions()
        .filter((i) => lead.settled(i))
        .map((i) => i.id),
    );
  }

  /** The turn ended: opens what it left to the person, if anything (true). */
  private endTurn(agentId: string): boolean {
    const decisions = this.coming.get(agentId);
    this.coming.delete(agentId);
    const since = this.turnEnded.get(agentId) ?? 0;
    this.turnEnded.set(agentId, Date.now());
    return !!decisions && this.openDecisions(agentId, decisions, since);
  }

  /**
   * Opens what the reply that just ended (after `since`) left to the person,
   * pointing at it. A newer ask about the same thing in the same room takes
   * the older one's place, notifying only if it's new to them. False: all of
   * it was settled already.
   */
  private openDecisions(agentId: string, decisions: Coming[], since: number): boolean {
    // tell_papa's own message, else (plans and queued work the app marked) the reply's
    // latest about the room, else the report or the app's message that raised it.
    const inReply = (m: ChatMessage | undefined) => (m && m.createdAt >= since ? m.id : undefined);
    const messageOf = ({ d, raisedBy }: Coming) =>
      d.messageId ??
      (d.room ? inReply(this.deps.agents.lastReplyMessage(agentId, d.room.id)) : undefined) ??
      raisedBy;
    // Queued work: one ask per room, about what's next there.
    const same = (a: Decision, b: Decision) =>
      a.room?.id === b.room?.id &&
      ((!!a.handOut && a.handOut === b.handOut) || (!!a.queuedId && !!b.queuedId));
    const open = decisions.filter(
      ({ d }, n) => !this.lead?.settled(d) && !decisions.slice(n + 1).some((later) => same(d, later.d)),
    );
    if (!open.length) return false;
    const replaced = this.decisions().filter((i) => open.some((c) => same(i, c.d)));
    this.resolve(
      replaced.map((i) => i.id),
      false,
    );
    // The reply's "finished" would say the same.
    this.resolve(
      this.openFor(agentId, 'done').map((i) => i.id),
      false,
    );
    const fresh = open.filter((c) => !replaced.some((i) => same(i, c.d)));
    open.forEach((c) => {
      const messageId = messageOf(c);
      this.add(agentId, { kind: 'decision', ...c.d, ...(messageId ? { messageId } : {}) }, c === fresh[0]);
    });
    return true;
  }

  /** Plans items, from before decisions: each a decision about no room now. */
  private convertPlans(): void {
    for (const i of this.deps.repos.needsYou.open()) {
      // Stored as it was: the kind is gone from the types.
      const p = i as unknown as { kind: string; task: string; id: string; agentId: string };
      if (p.kind !== 'plans') continue;
      this.deps.repos.needsYou.update(p.id, p.agentId, {
        kind: 'decision',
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
   * the card offering to archive the ones it can spare (LeadService.spareIn):
   * as many as it has over its crew, clean worktrees first, then the least
   * recently used, leaving out any with something the person hasn't seen yet
   * (a prompt, question, error or reply). One card per room, under its first
   * agent. `open`: it may bring the card up or add to it (an issue done or
   * released, a turn or background work ending, a terminal closing, a limit
   * changing, startup). Otherwise it only narrows or closes one (new work, an
   * agent made or archived, a room removed), so making an agent by hand never
   * brings one up. After the person keeps them, it doesn't come back until an
   * agent not among those kept is spare.
   */
  async reviewCrew(open: boolean, roomId?: string): Promise<void> {
    const crew = this.lead;
    if (!crew || this.closed) return;
    const ids = roomId
      ? [roomId]
      : [...new Set([...crew.rooms().map((r) => r.id), ...this.crewItems().map((i) => i.room.id)])];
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
      // Only narrowing (and no review that may open one is under way): the card's agents
      // still spare, in its order, with no need to check worktrees again.
      const current = this.crewItems().find((i) => i.room.id === roomId);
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

  /** Brings up, changes or closes the room's card to offer these agents. Without `open`, only narrows it. */
  private offerCrew(roomId: string, agentIds: string[], open: boolean): void {
    const current = this.crewItems().find((i) => i.room.id === roomId);
    const room = this.lead?.rooms().find((r) => r.id === roomId);
    const ids = !room ? [] : open ? agentIds : agentIds.filter((id) => current?.agentIds.includes(id));
    const [first] = ids;
    if (!first) {
      if (current) this.resolve([current.id]);
      return;
    }
    if (current) {
      if (ids.join() === current.agentIds.join()) return;
      this.deps.repos.needsYou.update(current.id, first, { kind: 'crew', room: current.room, agentIds: ids });
      this.publish();
      return;
    }
    const kept = this.deps.repos.needsYou.lastKeptCrew(roomId)?.agentIds ?? [];
    if (ids.every((id) => kept.includes(id))) return;
    // Quietly: nothing is waiting on them.
    this.add(first, { kind: 'crew', room: { id: roomId, name: (room as Room).name }, agentIds: ids }, false);
  }

  private crewItems(): CrewItem[] {
    return this.open().filter((i): i is CrewItem => i.kind === 'crew');
  }

  private noteLimits(rooms: Room[]): void {
    this.roomLimits = new Map(rooms.map((r) => [r.id, r.issueLimit]));
  }

  /** Closes the agent's open questions, telling whoever waits that no answer came. */
  private dropQuestions(agentId: string): void {
    const open = this.openFor(agentId, 'question');
    if (open.length === 0) return;
    this.resolve(open.map((i) => i.id));
    for (const q of open) {
      const reply = this.answers.get(q.id);
      this.answers.delete(q.id);
      reply?.(NO_ANSWER);
    }
  }

  private finished(agentId: string): void {
    if (this.isLookingAt(agentId) || this.handedOut(agentId)) return;
    // One "finished" per agent: the newest replaces the last.
    this.resolve(
      this.openFor(agentId, 'done').map((i) => i.id),
      false,
    );
    const reply = this.deps.agents.lastReply(agentId);
    this.add(agentId, { kind: 'done', summary: reply ? cut(reply, 1000) : 'Finished.' });
  }

  private turnProblem(agentId: string, message: string): void {
    if (this.handedOut(agentId)) return;
    // An error usually arrives twice (the error, then the turn ending with it): notify once.
    const prev = this.openFor(agentId, 'error');
    const repeat = prev.some((i) => Date.now() - i.createdAt < 5_000);
    this.resolve(
      prev.map((i) => i.id),
      false,
    );
    this.add(agentId, { kind: 'error', message: cut(message, 1000) }, !repeat);
  }

  /** Work from the majordomo, which hears how it goes and tells the person. */
  private handedOut(agentId: string): boolean {
    return this.lead?.hears(agentId) ?? false;
  }

  private isLookingAt(agentId: string): boolean {
    return this.viewing.focused && this.viewing.agentId === agentId;
  }

  private seen(agentId: string): void {
    const items = [...this.openFor(agentId, 'done'), ...this.openFor(agentId, 'error')];
    this.resolve(items.map((i) => i.id));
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
    this.deps.hub.publish({ type: 'needs-you-changed', items: this.list() });
  }

  private ping(item: NeedsYouItem): void {
    // Looking right at it: the chat shows it already.
    if (this.isLookingAt(item.agentId)) return;
    if (inDoNotDisturb(this.deps.dnd(), this.now())) {
      this.held++;
      return;
    }
    const name = this.deps.agents.get(item.agentId)?.name ?? 'An agent';
    this.deps.notify({ ...this.noticeFor(item, name), agentId: item.agentId });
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
      case 'done':
        return { title: `${name} finished`, body: plainText(item.summary, 200) };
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
    const open = this.open().length;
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
