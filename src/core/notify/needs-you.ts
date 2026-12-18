// Needs-you (ME-224): what waits on the person is worked out by the threads
// service, one row per thread (and the majordomo's error), so an ask shows the
// same in Needs-you, its thread and the pills, and answering it in one closes
// it in all. This service keeps the window and the person told of that:
//
// - It publishes the threads as they change, and notifies of each ask that
//   newly waits on the person, and of a new error of the majordomo's. During
//   do-not-disturb hours notices wait silently, and one summary follows.
// - A worker's error, or a turn it finished, is a notice only: what it said is
//   in its chat. None for work the majordomo handed out (LeadService.hears),
//   which it reports itself, nor for an agent the person is looking at.
// - It offers, one ask per room in the room's crew thread, to archive the
//   agents a room has beyond its crew (LeadService.spareIn), without a
//   notification: see reviewCrew.

import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { EventHub } from '../events/event-hub';
import { agentUncommitted } from '../rooms/worktrees';
import type { AppEvent } from '../../shared/ipc';
import { needsAnswer } from '../../shared/needs-answer';
import type { Agent, ChatMessage, DoNotDisturb, Room } from '../../shared/models';
import { inDoNotDisturb } from '../../shared/settings';
import { turnFailed } from '../../shared/agent-events';
import { plainText } from './plain-text';
import type { IThreadService } from '../threads/types';
import { papaAsks, type Ask, type NeedsYouRow } from '../../shared/threads';

/** What an agent whose questions are answered by a message reads instead of an answer to them. */
const ANSWERED_IN_CHAT = 'The person answered in the chat instead: their message follows.';

/** An error usually arrives twice (the error, then the turn ending with it): one notice within this. */
const REPEAT_MS = 5_000;

/** A notification to show. Clicking it should open `threadId`, if set, else `agentId`, if set. */
export interface Notice {
  title: string;
  body: string;
  agentId?: string;
  threadId?: string;
}

/** Text on one line, cut to `n` characters (error messages: they aren't Markdown). */
const oneLine = (t: string, n: number) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

type CrewAsk = Extract<Ask, { kind: 'crew' }>;

/** What this service needs from LeadService (made after it): for reviewCrew, and for handed-out work. */
export interface LeadWatch {
  rooms: () => Room[];
  /** LeadService.spareIn. */
  spare: (roomId: string) => Array<{ surplus: number; agents: Agent[] }>;
  /** LeadService.hears. */
  hears: (agentId: string) => boolean;
}

export class NeedsYouService {
  private viewing: { agentId: string | null; focused: boolean; threadId?: string | null } = {
    agentId: null,
    focused: false,
  };
  /** Notifications held back during do-not-disturb. */
  private held = 0;
  /** When each agent last failed, to tell one error that arrives twice from the next. */
  private erredAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lead: LeadWatch | undefined;
  /** Closed (the app is quitting): what agents do as they stop isn't told. */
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
  /**
   * Agents with an ask open when the threads were last told, or left out of an
   * offer for one since: to tell when one has none left. One raised and closed
   * between two tellings is seen only by the offer it kept the agent out of.
   */
  private asking = new Set<string>();
  /**
   * The changes to the threads not yet told, told together once what changed
   * them is done: one tell_papa is several changes, and each worked
   * out and sent every thread anew. `threadIds` null: any may have changed.
   */
  private pending: { messageIds: Set<string>; threadIds: Set<string> | null } | undefined;

  /** Reads only: nothing is changed, watched or timed until start(). */
  constructor(
    private readonly deps: {
      hub: EventHub;
      agents: AgentManager;
      threads: IThreadService;
      /** MessageRepo: what a turn that ended well said. */
      messages: { thisTurn: (agentId: string) => ChatMessage[] };
      notify: (notice: Notice) => void;
      /** Do-not-disturb hours, from the person's settings. */
      dnd: () => DoNotDisturb;
      now?: () => Date;
    },
  ) {
    // Here, not in start(): what listens for a turn's end hears it in the order the services are made.
    deps.agents.onTurnEnd((agentId) => {
      if (this.closed) return;
      // A turn outside a task (the person's chat with it, or one it starts itself after a task).
      // A task handed out ends later, when LeadService closes it (after any background work),
      // and that reviews it again.
      this.reviewCrewOf(agentId, true);
    });
  }

  /** Keeps the window and the person told. Not on a folder on hold (app.ts). */
  start(): void {
    const { hub, threads } = this.deps;
    this.unsubscribe = hub.subscribe((e) => this.handle(e));
    // What waits already was notified of in the run before.
    this.threadsWaiting = waitingKeys(threads.waiting());
    this.asking = askingAgents(threads.openAsks());
    this.unsubscribeThreads = threads.onChange((messageIds, threadIds) =>
      this.threadsChanged(messageIds, threadIds),
    );
    this.timer = setInterval(() => this.flushHeld(), 60_000);
    this.timer.unref?.();
  }

  /** The person is looking at this agent (or none), or this thread. */
  setViewing(agentId: string | null, focused: boolean, threadId: string | null = null): void {
    this.viewing = { agentId, focused, threadId };
  }

  /** How many things wait on the person, for the badge: a row per thread, and the majordomo's error. */
  count(): number {
    return this.deps.threads.waiting().length;
  }

  /**
   * The threads changed: the window hears (and where the messages whose links
   * changed sit now), and the person is notified of each thread with an ask
   * that newly waits on them, and of a new error of the majordomo's. An agent's
   * ask the majordomo just put to them counts as new: until then it waited on
   * the majordomo. Crew offers wait quietly (see reviewCrew).
   */
  private threadsChanged(messageIds: string[], threadIds: string[] | null): void {
    if (this.closed) return;
    if (!this.pending) {
      this.pending = { messageIds: new Set(), threadIds: new Set() };
      setImmediate(() => this.tell());
    }
    const { pending } = this;
    for (const id of messageIds) pending.messageIds.add(id);
    if (!threadIds) pending.threadIds = null;
    else for (const id of threadIds) pending.threadIds?.add(id);
  }

  private tell(): void {
    const { threads, hub } = this.deps;
    const pending = this.pending!;
    this.pending = undefined;
    if (this.closed) return;
    const messageIds = [...pending.messageIds];
    const summaries = threads.summaries();
    const waiting = threads.waiting(summaries);
    const changed = pending.threadIds && [...pending.threadIds];
    hub.publish({ type: 'threads-changed', threads: summaries, waiting, ...(changed ? { changed } : {}) });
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
    // An answer on its way waits on the majordomo till it's delivered; dropped, it waits on them again, as it did, not anew.
    const open = summaries.flatMap((s) => s.asks);
    const inHand = open.filter((a) => a.inHand && before.has(a.id));
    this.threadsWaiting = new Set([...waitingKeys(waiting), ...inHand.map((a) => a.id)]);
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
          : fresh.kind === 'notice'
            ? plainText(fresh.notice, 200)
            : fresh.questions?.length
              ? plainText(fresh.questions[0]!.question, 200)
              : `Wants to use ${fresh.tool}. Allow or deny it in the app.`;
      this.notice({ title: `${thread.title} waits on you`, body, threadId: thread.id });
    }
    // With nothing left open from them, the agents whose last ask closed may be spare.
    const wasAsking = this.asking;
    this.asking = askingAgents(open);
    for (const id of wasAsking) if (!this.asking.has(id)) this.reviewCrewOf(id, true);
  }

  close(): void {
    this.closed = true;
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
    if (e.type === 'permission-resolved') {
      // Answered where it showed: in the chat, Needs-you or the thread, it closes in all of them.
      // Cut off (its turn ended) isn't answered: its questions stay, late, to answer with a message,
      // and a tool prompt has nothing left to allow (settled by itself).
      if (e.outcome !== 'cancelled') this.deps.threads.closePrompt(e.requestId);
      else this.deps.threads.promptCut(e.requestId);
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
      if (!e.message.body.from && !this.deps.threads.messageThreads([e.message.id])[0]?.askIds.length)
        this.wroteTo(agentId);
      return;
    }
    if (e.type !== 'agent-event') return;
    const { agentId, event } = e;
    if (event.kind === 'error') this.turnProblem(agentId, event.message);
    else if (event.kind === 'turn_end') {
      if (turnFailed(event.result)) this.turnProblem(agentId, event.text ?? 'The turn ended with an error.');
      else if (event.result === 'success') this.finished(agentId);
    }
  }

  /**
   * The person wrote in an agent's own chat (not the majordomo's, which is
   * about many things): that answers what it asked them. Its live questions
   * are let go first, as it can't read a message while it waits on them; what
   * it asked earlier closes, its answer being the message.
   */
  private wroteTo(agentId: string): void {
    const { agents, threads } = this.deps;
    if (agents.get(agentId)?.role === 'lead') return;
    for (const p of agents.openPermissions(agentId))
      if (p.questions?.length)
        agents.respondPermission(p.requestId, { behavior: 'deny', message: ANSWERED_IN_CHAT });
    // Not one whose answer this may be, on its way: that closes it.
    for (const ask of threads.openAsks({ agentId }))
      if (!ask.inHand && (ask.kind === 'question' || (ask.kind === 'permission' && ask.late)))
        threads.dismiss(ask.id);
  }

  /**
   * A worker's turn ended well: the person is told, unless the majordomo hears
   * of it or they're reading it. What it asks them in words gets the notice an
   * ask would, even while they read it, as there's no ask to answer it with:
   * they answer in its chat.
   */
  private finished(agentId: string): void {
    if (this.handedOut(agentId) || this.isLead(agentId)) return;
    // What it said in an earlier turn isn't what it finished with.
    const reply = this.deps.messages.thisTurn(agentId).findLast((m) => m.body.type === 'assistant')?.body;
    const text = reply?.type === 'assistant' ? reply.text : undefined;
    const asks = text && needsAnswer(text);
    if (this.isLookingAt(agentId) && !asks) return;
    const name = this.deps.agents.get(agentId)?.name ?? 'An agent';
    this.notice(
      asks
        ? { title: `${name} needs an answer`, body: plainText(asks, 200) }
        : { title: `${name} finished`, body: plainText(text || 'Finished.', 200) },
      agentId,
    );
  }

  /** A worker's error. The majordomo's is told as its error row (threadsChanged). */
  private turnProblem(agentId: string, message: string): void {
    if (this.handedOut(agentId) || this.isLead(agentId)) return;
    const now = Date.now();
    const repeat = now - (this.erredAt.get(agentId) ?? 0) < REPEAT_MS;
    this.erredAt.set(agentId, now);
    if (repeat || this.isLookingAt(agentId)) return;
    const name = this.deps.agents.get(agentId)?.name ?? 'An agent';
    this.notice({ title: `${name} hit an error`, body: oneLine(message, 200) }, agentId);
  }

  watchLead(lead: LeadWatch): Promise<void> {
    this.lead = lead;
    this.noteLimits(lead.rooms());
    return this.reviewCrew(true);
  }

  /**
   * Checks a room's agents (every room's, without one) against its crew, for
   * the ask offering to archive the ones it can spare (LeadService.spareIn):
   * as many as it has over its crew, clean worktrees first, then the least
   * recently used, leaving out any with an ask still open. One ask per room,
   * in its crew thread. `open`: it may raise the ask or add to it (an issue
   * done or released, a turn or background work ending, a terminal closing, a
   * limit changing, an ask closing, startup). Otherwise it only narrows or
   * closes one (new work, an agent made or archived, a room removed), so
   * making an agent by hand never brings one up. After the person keeps them,
   * it doesn't come back until an agent not among those kept is spare.
   */
  async reviewCrew(open: boolean, roomId?: string): Promise<void> {
    const crew = this.lead;
    if (!crew || this.closed) return;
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

  /** The room's spare agents, by engine, without those with an ask open (the person hasn't seen to it yet). */
  private spare(crew: LeadWatch, roomId: string): Array<{ surplus: number; agents: Agent[] }> {
    const asking = askingAgents(this.deps.threads.openAsks());
    for (const id of asking) this.asking.add(id);
    return crew.spare(roomId).map((g) => ({ ...g, agents: g.agents.filter((a) => !asking.has(a.id)) }));
  }

  /**
   * Raises, narrows or withdraws the room's offer of these agents, in its crew
   * thread. Without `open`, only narrows it. It's the app's, not an agent's.
   */
  private offerCrew(roomId: string, agentIds: string[], open: boolean): void {
    const { threads } = this.deps;
    const current = this.crewOffers().find((o) => o.roomId === roomId)?.ask;
    const room = this.lead?.rooms().find((r) => r.id === roomId);
    const ids = !room ? [] : open ? agentIds : agentIds.filter((id) => current?.agentIds.includes(id));
    if (!ids.length) {
      // Its agents all went (or its room did): it no longer applies, and the person never chose.
      if (current) threads.withdraw(current.id);
      return;
    }
    // The same ask, narrowed or added to: one ask, not notified again. Unchanged, it changes nothing.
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
    return threads.openAsks().flatMap((ask) => {
      if (ask.kind !== 'crew') return [];
      const roomId = threads.get(ask.threadId)?.roomId;
      return roomId ? [{ ask, roomId }] : [];
    });
  }

  private noteLimits(rooms: Room[]): void {
    this.roomLimits = new Map(rooms.map((r) => [r.id, r.issueLimit]));
  }

  /** Work from the majordomo, which hears how it goes and tells the person. */
  private handedOut(agentId: string): boolean {
    return this.lead?.hears(agentId) ?? false;
  }

  private isLead(agentId: string): boolean {
    return this.deps.agents.get(agentId)?.role === 'lead';
  }

  private isLookingAt(agentId: string): boolean {
    return this.viewing.focused && this.viewing.agentId === agentId;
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

/** Agents with an ask open, besides the app's crew offers. */
function askingAgents(open: Ask[]): Set<string> {
  return new Set(open.flatMap((a) => (a.kind === 'crew' ? [] : [a.agentId])));
}

/** What waits on the person, by key: each ask's id, and the error's message. */
function waitingKeys(rows: NeedsYouRow[]): Set<string> {
  return new Set(
    rows.flatMap((r) => (r.kind === 'error' ? [r.error.messageId] : papaAsks(r.summary).map((a) => a.id))),
  );
}
