// Keeps the time per Linear issue, for Harvest (the person's rules):
// - An agent counts while it works on the issue, and a worker while it waits
//   on work it runs in the background, until that ends (not while it waits on
//   a permission prompt, is queued or idle). Waiting on nothing but a server
//   isn't work, in the background or holding a turn open: once one is found,
//   what was counted since it started listening comes off, unless it's been
//   logged (agents/waits.ts). Time before that, like its build, stays.
//   The majordomo's replies count only
//   for the issues they're about: its report on the issue, or a message it
//   says is about it (about_issue, plan, delegate, issue_done).
// - The person counts while active in the app, each minute in one place only
//   (person-time.ts): the issue whose chat they have open, or the one they
//   respond to next, or Business Operations. This file tells it what they do
//   that's a response: a message, an answer or a click about an issue.
// - Business Operations time goes to the majordomo to log once a day, per
//   client, as the person starts their day.
// - The person's UAT timer counts while it runs (one at a time, on one issue),
//   for testing done outside the app. It has no idle cutoff, but stops itself
//   after UAT_MAX_MS, and on sleep, a hang or a crash counts only up to the last
//   moment the app knew it was running (uatEnd). Like the rest of the person's
//   time, it counts as exactly what it ran.
// - Gaps of over ten minutes don't count (see spans.ts). When the person comes
//   back to the app after such a gap, the app asks whether to count their time
//   away (at most AWAY_MAX_MS of it, from when they left), and on which issues.
//   What they count is activity (source 'away'), split by day and logged like
//   the rest. The same minutes away can't be counted on two issues.
// - When the issue is done, its time goes to the majordomo to log, one Harvest
//   entry per day. Work after that is rework: a new entry of its own.

import type { Repos } from '../db';
import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { EventHub } from '../events/event-hub';
import type { AgentStatus } from '../../shared/agent-events';
import { midnight } from '../../shared/days';
import {
  AWAY_MAX_MS,
  AWAY_MIN_MS,
  AWAY_STEPS,
  SAVE_EVERY_MS,
  uatEnd,
  type Agent,
  type AwayOffer,
  type BusinessEntry,
  type ChatMessage,
  type IssueEntry,
  type IssueRef,
  type IssueTime,
  type OwnTime,
  type Panel,
  type PickIssue,
  type TimeAway,
  type TimeHistory,
  type UatRun,
  type UatTimer,
} from '../../shared/models';
import type { AllActivity, AwayRecord, KnownIssue, OpenTime } from '../db';
import { JOIN_MS, byDay, dayOf, firstOf, lengthMs, stretches, subtract, totalMs, type Span } from './spans';
import { PersonTime, messageText, refOf, type Target, type View } from './person-time';
import { writtenAt } from '../../shared/replied';
import type { AskRow } from '../../shared/threads';

/** Statuses in which an agent is working: not starting a session, nor waiting on a permission prompt. */
const WORKING = new Set<AgentStatus>(['thinking', 'reading', 'editing', 'running_command']);

/** Who logs it: from the person's Done button the majordomo is told; its own call gets the answer back. */
export type DoneBy = 'person' | 'majordomo';

/** What the majordomo says a message of the person's is about: any of these, sharing its time evenly. */
export interface MessageAbout {
  issues: IssueRef[];
  /** By name: their Business Operations. */
  clients: string[];
  /** Neither an issue nor a client: the person's own Business Operations. */
  none: boolean;
  /** An earlier message, whose time is still unplaced; unset: the one it's replying to. */
  messageId?: string;
}

/** How much of a message the Time tab and the majordomo get, to tell which it is. */
const QUOTE_MAX = 300;

export class TimeKeeper {
  private focused = false;
  private readonly person: PersonTime;
  /** Entries being sent to the majordomo now, by id: one goes once. */
  private sending = new Set<string>();
  /** The day (its midnight) Business Operations time was last looked at to hand over. */
  private handedOver = 0;
  /** Agents counting right now: on which issues, each since when, and whether they only wait then. */
  private working = new Map<string, { waits: boolean; on: Map<string, number> }>();
  /** Each agent's last status. */
  private statuses = new Map<string, AgentStatus>();
  /** The issues the majordomo's current reply is about, through any pauses for permission. */
  private leadTurn = new Set<string>();
  /** Issues it's been sent a report on: its next reply is about them. */
  private leadNext = new Set<string>();
  private leadInTurn = false;
  private unsubscribe: (() => void) | undefined;
  private saver: ReturnType<typeof setInterval> | undefined;

  /** Reads only: nothing is changed, watched or timed until start(). */
  constructor(
    private readonly deps: {
      repos: Repos;
      agents: AgentManager;
      hub: EventHub;
      /** An issue was marked done. */
      onDone?: (issue: IssueRef) => void;
      /** The client whose room it is, if known. */
      clientOf?: (roomId: string) => string | null;
      /** An issue the person's Linear lookup found (main's own, never the window's word), with its project's name. */
      lookedUp?: (issueId: string) => { issue: IssueRef; project: string | null } | null;
      now?: () => number;
    },
  ) {
    this.person = new PersonTime({
      repos: deps.repos,
      issueOf: (agentId) => this.issueOf(agentId),
      liveUat: () => this.timerSpans(deps.repos.issueTime.uatTimer(), this.now()),
      queuedAt: () => deps.agents.unsavedSince(),
      clientOf: (view) => {
        const [kind, id] = view?.split(':') ?? [];
        const roomId = kind === 'agent' ? deps.agents.get(id!)?.roomId : kind === 'room' ? id : null;
        return (roomId && deps.clientOf?.(roomId)) || null;
      },
    });
    // Here, not in start(): what listens for a turn's end hears it in the order the services are made.
    deps.agents.onTurnEnd((agentId) => {
      if (deps.agents.get(agentId)?.role !== 'lead') return;
      this.leadInTurn = false;
      this.leadTurn.clear();
      if (!this.person.replying()) return;
      this.person.settle();
      this.publish();
    });
    deps.agents.onWaitChange((agentId, serverTime, now) => {
      if (serverTime.length) {
        // Its time up to now has to be there to come off.
        this.save(now);
        deps.repos.issueTime.removeWaiting(agentId, serverTime);
      }
      const status = this.statuses.get(agentId);
      if (status) this.status(agentId, status, now);
      if (serverTime.length) this.publish();
    });
  }

  /** Settles what the last run left, then keeps the time. Not on a folder on hold (app.ts). */
  start(): void {
    const { repos, hub } = this.deps;
    // Messages whose reply a crash cut off.
    this.person.settleLeft((id) => {
      const m = repos.messages.get(id);
      const issue = m && this.answeredIssue(m);
      return issue ? [issue.id] : [];
    });
    this.unsubscribe = hub.subscribe((e) => {
      if (e.type === 'agent-event' && e.event.kind === 'status') this.status(e.agentId, e.event.status);
      if (e.type !== 'message') return;
      if (e.message.body.type === 'user' && !e.message.body.from) this.wrote(e.message);
      else if (e.message.body.type === 'note' && e.message.body.unsent) this.person.unsent(e.message.id);
    });
    // A timer left from a crash: its time is saved up to when it was last seen running.
    const left = repos.issueTime.uatTimer();
    if (left) repos.issueTime.stopUat(left.lastSeenAt);
    this.settleAways();
    this.saver = setInterval(() => this.save(), SAVE_EVERY_MS);
    this.saver.unref?.();
  }

  /** Saves agents' work so far; each picks up from now (the spans join up again). */
  save(now = this.now()): void {
    for (const [agentId, { on }] of this.working) {
      for (const id of on.keys()) {
        this.count(agentId, id, now);
        on.set(id, now);
      }
    }
    this.saveUat(now);
  }

  /** The UAT timer running, for the status bar. */
  uat(): UatRun | null {
    const t = this.deps.repos.issueTime.uatTimer();
    const issue = t && this.deps.repos.issueTime.issue(t.issueId);
    return t && issue
      ? {
          issue: refOf(issue),
          startedAt: t.startedAt,
          lastSeenAt: t.lastSeenAt,
        }
      : null;
  }

  /** Starts the UAT timer on the issue, stopping any other: on a done issue, that's rework. */
  startUat(issue: IssueRef): void {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    issueTime.upsertIssue(issue);
    this.active();
    this.person.respond([issue.id], now, { rework: true });
    this.endUat(now);
    issueTime.startUat(issue.id, now);
    this.publish();
  }

  /** Starts the UAT timer on what an ask is about (askIssue). Null if that's none. */
  startUatFor(askId: string): IssueRef | null {
    const ask = this.deps.repos.asks.get(askId);
    if (!ask) throw new Error(`No ask ${askId}.`);
    const issue = this.askIssue(ask);
    if (issue) this.startUat(issue);
    return issue;
  }

  /**
   * What an ask is about: its thread's issue, else the one it settles with,
   * else its agent's latest task's (an agent's ask in a thread about no issue).
   * A crew offer is about none: its agents' tasks aren't what it asks.
   */
  private askIssue(ask: AskRow): IssueRef | null {
    const { repos } = this.deps;
    if (ask.kind === 'crew') return null;
    const issueId = repos.threads.get(ask.threadId)?.issueId;
    const known = issueId ? repos.issueTime.issue(issueId) : undefined;
    return (
      (known && { id: known.id, title: known.title, url: known.url }) ??
      (ask.kind === 'question' ? ask.settle?.issue : undefined) ??
      repos.delegations.list({ workerAgentId: ask.agentId })[0]?.issue ??
      null
    );
  }

  /** Starts the UAT timer on an issue the person picked (pick). */
  startUatOn(issueId: string): IssueRef {
    const { issue } = this.keep(this.pick(issueId));
    this.startUat(issue);
    return issue;
  }

  stopUat(): void {
    if (this.endUat(this.now())) this.publish();
  }

  /**
   * The computer is going to sleep: the timer stops, as sleep isn't testing
   * (and a laptop closed overnight would otherwise count up to its cap).
   */
  suspend(): void {
    this.stopUat();
  }

  /**
   * Saves the UAT timer's time, or stops it if it outran its cap or the app
   * stopped seeing it. Either way the window hears, so its clock (uatEnd, from
   * when the timer was last seen) shows only what counts, and stops if these
   * saves do (the app hung).
   */
  private saveUat(now: number): void {
    const t = this.deps.repos.issueTime.uatTimer();
    if (!t) return;
    const end = uatEnd(t, now);
    if (end < now) this.deps.repos.issueTime.stopUat(end);
    else this.deps.repos.issueTime.uatSeen(now);
    this.publish();
  }

  /** Stops the UAT timer, counting what `uatEnd` allows; says whether one ran. */
  private endUat(now: number): boolean {
    const t = this.deps.repos.issueTime.uatTimer();
    if (!t) return false;
    this.deps.repos.issueTime.stopUat(uatEnd(t, now));
    return true;
  }

  /** Open issues and their time so far, for the Time tab and the chat header. */
  list(): IssueTime[] {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    const issues = issueTime.openIssues();
    const opens = issueTime.openOf(issues.map((i) => i.id));
    const live = this.lives(now);
    return issues.map((issue) => {
      const open = opens.get(issue.id)!;
      const { agents, uat } = live(issue.id);
      return {
        issue: refOf(issue),
        trackedMs: totalMs([...open.spans, ...agents], [...open.exactSpans, ...uat]),
        uatMs: totalMs([], [...open.uatSpans, ...uat]),
        awayMs: totalMs([], open.awaySpans),
        adjustMs: open.adjustMs,
        asOf: now,
        growing: agents.length + uat.length > 0,
        working: agents.length > 0,
        waiting: issue.waitingSince !== null,
      };
    });
  }

  /**
   * Today so far (issues' open time and entries logged, and the person's time
   * on none), and every entry, newest first.
   */
  history(): TimeHistory {
    const { issueTime, personTime } = this.deps.repos;
    const now = this.now();
    const date = dayOf(now);
    let hours = 0;
    const issues = issueTime.openIssues();
    const opens = issueTime.openOf(issues.map((i) => i.id));
    const live = this.lives(now);
    for (const issue of issues) {
      const open = opens.get(issue.id)!;
      const { agents, uat } = live(issue.id);
      const days = byDay([...open.spans, ...agents], open.adjustMs, now, [...open.exactSpans, ...uat]);
      hours += days.find((d) => d.date === date)?.hours ?? 0;
    }
    const all = issueTime.entries();
    const known = issueTime.issues(all.map((e) => e.issueId));
    const entries = all.flatMap((e) => {
      const issue = known.get(e.issueId);
      return issue ? [{ ...e, issue: refOf(issue) }] : [];
    });
    // Time on no issue, not handed over yet (what is, is from before today).
    const own = [
      ...personTime.held(),
      ...[...personTime.unplaced(), ...personTime.business()].flatMap((x) => x.spans),
    ];
    hours += byDay([], 0, now, own).find((d) => d.date === date)?.hours ?? 0;
    for (const e of entries) hours += e.days.find((d) => d.date === date)?.hours ?? 0;
    return {
      today: { date, hours: Math.round(hours * 100) / 100 },
      entries,
      // One with no time only asked the majordomo about unplaced messages.
      business: personTime.entries().filter((e) => e.days.length),
      clients: personTime.clients(),
    };
  }

  /** The person's time that's on no issue, for the Time tab. */
  own(): OwnTime {
    const { personTime } = this.deps.repos;
    return {
      business: personTime.business().map(({ client, spans }) => ({ client, ms: lengthMs(spans) })),
      unplaced: this.unplaced(),
      heldMs: lengthMs(personTime.held()),
    };
  }

  /** Messages still unplaced: all, or those the majordomo was asked about in that handover (null: not yet). */
  private unplaced(askedIn?: string | null): OwnTime['unplaced'] {
    const { messages, personTime } = this.deps.repos;
    return personTime
      .unplaced()
      .filter((u) => askedIn === undefined || u.askedIn === askedIn)
      .map(({ messageId, spans }) => {
        const m = messages.get(messageId);
        return {
          messageId,
          text: m ? quoteOf(m) : '',
          at: m ? writtenAt(m) : (spans.at(-1)?.[1] ?? 0),
          ms: lengthMs(spans),
        };
      });
  }

  /** The person says what an unplaced message's time was for. */
  place(messageId: string, to: Target): void {
    // The issue is kept first (the time needs its row), and not at all if placing fails.
    this.deps.repos.personTime.change(() => {
      if ('issueId' in to) this.keep(this.pick(to.issueId));
      if (!this.person.placeMessage(messageId, [to], { rework: true }))
        throw new Error('That time has been placed already.');
    });
    this.publish();
  }

  /** What the window shows: a panel (`roomId`: the room's page, if it's that), else the agent's chat. */
  setViewing(
    agentId: string | null,
    focused: boolean,
    panel: Panel | null = null,
    roomId: string | null = null,
  ): void {
    this.focused = focused;
    // Not presence: the app changes the view by itself too (an archived agent's chat falls back to
    // the majordomo's), and the person coming back always moves the mouse or types, which
    // personActive hears. With another window in front, the app is still on the same thing.
    this.person.look(this.viewOf(agentId, panel, roomId), this.now());
  }

  private viewOf(agentId: string | null, panel: Panel | null, roomId: string | null): View {
    switch (panel) {
      case 'time':
      case 'settings':
        return 'estate';
      case 'needs-you':
        return 'needs-you';
      // Until the threads are wired in, reading one counts as the majordomo's chat.
      case 'thread':
        return 'majordomo';
      case 'room':
        return roomId ? `room:${roomId}` : null;
      case null:
        if (!agentId) return null;
        return this.deps.agents.get(agentId)?.role === 'lead' ? 'majordomo' : `agent:${agentId}`;
    }
  }

  /** The person used the window (the window sends this at most every so often while they do). */
  personActive(): void {
    if (!this.focused) return;
    this.active();
    this.publish();
  }

  /**
   * The person did something in the app at `at` (now, unless it's a message
   * that waited), in any view. Back after over IDLE_MS away, with some of it
   * left that an issue can count, that's a time away to ask about.
   */
  private active(at = this.now()): void {
    const now = this.now();
    const away = this.person.input(Math.min(at, now));
    if (away) {
      const [startAt, endAt] = away;
      // Away testing with the UAT timer, say, it's counted already.
      if (lengthMs(this.free({ startAt, endAt }, now)) >= AWAY_MIN_MS)
        this.deps.repos.issueTime.addAway(startAt, endAt);
    }
    this.handOver(now);
  }

  /**
   * The person's message reached an agent: about that agent's issue. To the
   * majordomo, it's about what the majordomo says (about_issue), or the
   * decision it answers from Needs-you.
   */
  private wrote(m: ChatMessage): void {
    const agent = this.deps.agents.get(m.agentId);
    if (!agent) return;
    if (agent.role !== 'lead') return this.respondTo([this.issueOf(agent.id)], { rework: true });
    const at = Math.min(writtenAt(m), this.now());
    this.active(at);
    const issue = this.answeredIssue(m);
    if (issue) {
      // The reply it starts is about it.
      this.noLongerWaits(issue);
      this.leadNext.add(issue.id);
    }
    this.person.toMajordomo(m.id, at, issue ? [issue.id] : []);
    this.publish();
  }

  /** The issue of the majordomo's ask the person's message answers, from Needs-you or its thread. */
  private answeredIssue(m: ChatMessage): IssueRef | null {
    const askId = this.deps.repos.threadLinks.of(m.id).find((l) => l.role === 'answers')?.askId;
    const ask = askId && this.deps.repos.asks.get(askId);
    return ask ? this.askIssue(ask) : null;
  }

  /**
   * The person did something about these issues (null: something on none, so
   * their time waits for what they do next). Only what starts work on a done
   * one (`rework`) opens it again.
   */
  respondTo(issueIds: ReadonlyArray<string | null | undefined>, opts: { rework?: boolean } = {}): void {
    this.active();
    this.person.respond(
      issueIds.filter((id): id is string => Boolean(id)),
      this.now(),
      opts,
    );
    this.publish();
  }

  /**
   * The person answered or dismissed an ask, from Needs-you or its thread.
   * Their answer to the majordomo's or the app's goes to the majordomo as their
   * message (ThreadService.answer), counted as it's written (wrote), so isn't
   * counted here too. Anything else is about the ask's issue (askIssue, else
   * the asking agent's), which no longer waits on them. One about none (a crew
   * offer, say) leaves their time waiting for what they do next.
   */
  respondToAsk(ask: AskRow, how: 'answer' | 'dismiss'): void {
    const majordomos = ask.agentId === APP_SENDER || this.deps.agents.get(ask.agentId)?.role === 'lead';
    if (how === 'answer' && majordomos) return;
    const issue = this.askIssue(ask);
    if (!issue) return this.respondTo([null]);
    this.deps.repos.issueTime.upsertIssue(issue);
    // Before it stops waiting: a done one that waited on this answer is open only by that.
    this.respondTo([issue.id]);
    this.noLongerWaits(issue);
    this.publish();
  }

  /** Until ipc passes the ask itself (respondToAsk). */
  respondToCard(askId: string): void {
    const ask = this.deps.repos.asks.get(askId);
    if (ask) this.respondToAsk(ask, 'dismiss');
  }

  /**
   * The person answered an agent's permission prompt or questions: about its
   * issue. The majordomo's is part of the reply under way.
   */
  respondToAgent(agentId: string): void {
    if (this.deps.agents.get(agentId)?.role !== 'lead') return this.respondTo([this.issueOf(agentId)]);
    this.active();
    this.person.toMajordomo(null, this.now(), []);
    this.publish();
  }

  /**
   * The person answered an ask from its form. One of the majordomo's or the
   * app's goes to the majordomo as their message, counted as it's written
   * (wrote); an agent's is about its issue (askIssue), which waits on them no
   * more.
   */
  respondToQuestion(askId: string): void {
    const ask = this.deps.repos.asks.get(askId);
    if (ask) this.respondToAsk(ask, 'answer');
  }

  /**
   * Time away still asked about, oldest first, and what each issue can count of
   * it. One with nothing left to count or undo isn't shown. Reads only, as the
   * window asks for it on a folder on hold too: `settleAways` answers those.
   */
  aways(): TimeAway[] {
    return this.openAways().shown;
  }

  /**
   * Answers each time away the person counted that has nothing left to count or
   * undo, so it can't come back later unasked (say, all of it counted, then
   * logged). One they never counted any of stays open, as an issue may yet open
   * that can take it. Returns the ones still asked about.
   */
  private settleAways(): TimeAway[] {
    const { shown, over } = this.openAways();
    for (const id of over) this.deps.repos.issueTime.answerAway(id, this.now());
    return shown;
  }

  private openAways(): { shown: TimeAway[]; over: string[] } {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    const over: string[] = [];
    const shown = issueTime.openAways().flatMap((a) => {
      const { leftMs, offers } = this.assess(a, now);
      // Nothing left to count. Time counted and not logged keeps it shown (falls through), so
      // the person can still undo until they say they're done with it.
      if (leftMs < AWAY_MIN_MS && !offers.some((o) => o.countedMs > 0)) {
        if (issueTime.awayCountedIn(a.startAt, a.endAt)) over.push(a.id);
        return [];
      }
      return [{ id: a.id, startAt: a.startAt, endAt: a.endAt, countEndAt: countEnd(a), leftMs, offers }];
    });
    return { shown, over };
  }

  /**
   * What a time away (stored or not yet) can count on each issue the person
   * may pick (those agents' time covers too, to show why not), and what's left
   * to count: all they haven't spent, as an issue from Linear no agent worked
   * on can take it all, whatever agents counted on the ones here.
   */
  private assess(
    a: Pick<AwayRecord, 'startAt' | 'endAt'>,
    now: number,
  ): { leftMs: number; offers: AwayOffer[] } {
    const { issueTime } = this.deps.repos;
    const free = this.free(a, now);
    // The issues the person left from and came back to: what they were on within a moment of
    // either end (JOIN_MS, as activity that close is stored as one span).
    const suggested = issueTime.issuesAround(a.startAt, a.endAt, JOIN_MS);
    const picks = this.pickable(suggested);
    const facts = this.offerFacts(
      picks.map((p) => p.issue.id),
      now,
    );
    const offers = picks.map(
      (p) => this.offer(p, a, free, suggested.includes(p.issue.id), now, facts(p.issue.id)).offer,
    );
    return { leftMs: lengthMs(free), offers };
  }

  /**
   * Issues the person can put time on, each once: those in flight in any room,
   * those with time open or waiting on them, then the latest the app knows
   * (some logged: time on them is rework). `also`: issues the app keeps to put
   * first, if not there already.
   */
  pickable(also: readonly string[] = []): PickIssue[] {
    const { issueTime, delegations } = this.deps.repos;
    const picks = new Map<string, Omit<PickIssue, 'loggedAt'>>();
    const add = (i: KnownIssue | undefined, roomId: string | null = null) => {
      if (!i) return;
      const had = picks.get(i.id);
      if (had) had.roomId ??= roomId;
      else picks.set(i.id, { issue: refOf(i), project: i.project, roomId });
    };
    const inFlight = delegations.issuesInFlight();
    const known = issueTime.issues([...also, ...inFlight.flatMap((f) => (f.issue ? [f.issue.id] : []))]);
    for (const id of also) add(known.get(id));
    for (const f of inFlight) {
      // Kept since its hand-out (about); its title, as Linear last told it, is the app's.
      if (f.issue) add(known.get(f.issue.id) ?? { ...f.issue, waitingSince: null, project: null }, f.roomId);
    }
    const open = issueTime.openIssues();
    for (const i of open) add(i);
    for (const i of issueTime.recentIssues()) add(i);
    const logged = issueTime.loggedAt([...picks.keys()]);
    const isOpen = new Set(open.map((i) => i.id));
    return [...picks.values()].map((p) => ({
      ...p,
      loggedAt: isOpen.has(p.issue.id) ? null : (logged.get(p.issue.id) ?? null),
    }));
  }

  /**
   * An issue the person picked by its ID: one they can pick (pickable, with
   * any the app keeps added), else one their Linear lookup found. The window's word
   * for its title, link or project is never taken.
   */
  private pick(issueId: string): PickIssue {
    const { issueTime } = this.deps.repos;
    const p = this.pickable([issueId]).find((x) => x.issue.id === issueId);
    if (p) return p;
    const found = this.deps.lookedUp?.(issueId);
    if (!found) throw new Error(`No issue ${issueId}: look it up in Linear again.`);
    return {
      issue: refOf(found.issue),
      project: found.project,
      roomId: null,
      loggedAt: issueTime.lastCompletedAt(issueId),
    };
  }

  /** The app keeps the issue picked from now, with its project as the person's lookup found it, if it did. */
  private keep(p: PickIssue): PickIssue {
    const { issueTime } = this.deps.repos;
    if (issueTime.issue(p.issue.id)) return p;
    issueTime.upsertIssue(p.issue);
    const found = this.deps.lookedUp?.(p.issue.id);
    if (found) issueTime.setProjects([{ id: p.issue.id, project: found.project }], this.now());
    return p;
  }

  /**
   * What a time away can count on an issue the person picked that it doesn't
   * offer: one their Linear lookup found. Counted by the same rule as offers.
   */
  awayOffer(awayId: string, issueId: string): AwayOffer {
    const a = this.openAway(awayId);
    const now = this.now();
    return this.offer(this.pick(issueId), a, this.free(a, now), false, now).offer;
  }

  /**
   * Counts a time away on the issue: all it can (`minutes` unset), or that many
   * minutes from when the person left. On a done issue, that's rework.
   */
  countAway(awayId: string, issueId: string, minutes?: number): void {
    const { issueTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    const p = this.pick(issueId);
    const o = this.offer(p, a, this.free(a, now), false, now);
    if (o.offer.maxMs < AWAY_MIN_MS)
      throw new Error(`There's none of that time away left to count on ${issueId}.`);
    if (minutes !== undefined && !o.offer.minutes.includes(minutes)) {
      throw new Error(`${minutes} minutes can't be counted on ${issueId} from that time away.`);
    }
    this.keep(p);
    issueTime.addAwayTime(issueId, minutes === undefined ? o.can : firstOf(o.can, minutes * 60_000));
    this.publish();
  }

  /** Takes off what was counted on the issue from a time away still asked about (unless it's been logged). */
  uncountAway(awayId: string, issueId: string): void {
    const a = this.openAway(awayId);
    this.deps.repos.issueTime.uncountAway(issueId, a.startAt, a.endAt);
    this.publish();
  }

  /** Done with it: the rest (if any) wasn't work, and it's not asked about again. */
  dismissAway(awayId: string): void {
    this.deps.repos.issueTime.answerAway(this.openAway(awayId).id, this.now());
    this.publish();
  }

  private openAway(awayId: string): AwayRecord {
    const a = this.deps.repos.issueTime.away(awayId);
    if (!a || a.answeredAt !== null) throw new Error('That time away has been answered already.');
    return a;
  }

  /**
   * The part of a time away that can count (up to countEnd) the person hasn't
   * spent yet: counted from a time away on an issue, or timing UAT (its unsaved
   * time too, as saveUat will count it).
   */
  private free(a: Pick<AwayRecord, 'startAt' | 'endAt'>, now: number): Span[] {
    const [start, end] = [a.startAt, countEnd(a)];
    const uat = this.timerSpans(this.deps.repos.issueTime.uatTimer(), now);
    return subtract([[start, end]], [...this.deps.repos.issueTime.personTimeIn(start, end), ...uat]);
  }

  /**
   * What the issue can count of a time away (`free`, what's left of it): all
   * but what the issue counts anyway (an agent on it, logged or not), and the
   * steps shorter than that. Time away counted joins nothing (see spans.ts),
   * so each adds exactly what it says. Reads only: the issue may not be kept
   * yet (one from Linear).
   */
  private offer(
    pick: PickIssue,
    a: Pick<AwayRecord, 'startAt' | 'endAt'>,
    free: readonly Span[],
    suggested: boolean,
    now: number,
    { all, open, agents, uat }: OfferFacts = this.offerFacts([pick.issue.id], now)(pick.issue.id),
  ): { offer: AwayOffer; can: Span[] } {
    const counts = stretches([...all.spans, ...agents], [...all.exactSpans, ...uat]);
    const can = subtract(free, counts);
    const maxMs = lengthMs(can);
    const countedMs = lengthMs(open.awaySpans.filter(([s, e]) => s >= a.startAt && e <= a.endAt));
    // A step leaves at least AWAY_MIN_MS, else it's "Count all" again under another label.
    const minutes = AWAY_STEPS.filter((m) => m * 60_000 + AWAY_MIN_MS <= maxMs);
    return {
      offer: {
        ...pick,
        suggested,
        maxMs,
        minutes,
        countedMs,
        covered: countedMs === 0 && maxMs < AWAY_MIN_MS && lengthMs(free) >= AWAY_MIN_MS,
      },
      can,
    };
  }

  /** What `offer` reads about each of these issues: a query per table, not per issue, as a time away offers many. */
  private offerFacts(ids: readonly string[], now: number): (issueId: string) => OfferFacts {
    const { issueTime } = this.deps.repos;
    const all = issueTime.allActivityOf(ids);
    const open = issueTime.openOf(ids);
    const live = this.lives(now);
    return (id) => ({ all: all.get(id)!, open: open.get(id)!, ...live(id) });
  }

  /**
   * Work on the issue was planned, queued or handed out. By the majordomo
   * (`byLead`), that's what it's replying to, unless it says otherwise.
   */
  about(issue: IssueRef, byLead = true): void {
    this.noLongerWaits(issue);
    if (byLead) {
      this.person.known(issue.id);
      this.leadOn(issue.id);
    }
    this.publish();
  }

  /** The majordomo closed asks about these issues with the person's message `m`. */
  decided(m: ChatMessage, issues: readonly IssueRef[]): void {
    for (const i of issues) {
      this.noLongerWaits(i);
      if (this.person.replying(m.id)) this.person.known(i.id);
      if (!this.person.doneSince({ issueId: i.id }, writtenAt(m))) this.leadOn(i.id);
    }
    if (!this.person.replying(m.id))
      this.person.placeMessage(
        m.id,
        issues.map((i) => ({ issueId: i.id })),
      );
    this.publish();
  }

  /** The majordomo says what the person's message is about (about_issue). */
  saysAbout(a: MessageAbout): void {
    const { repos, agents } = this.deps;
    const targets: Target[] = [
      ...a.issues.map((i) => ({ issueId: i.id })),
      ...a.clients.map((client) => ({ client })),
      ...(a.none ? [{ client: null }] : []),
    ];
    if (!targets.length) throw new Error('Name the issues or clients it is about, or say none.');
    for (const i of a.issues) repos.issueTime.upsertIssue(i);
    if (a.messageId && !this.person.replying(a.messageId)) {
      if (!this.person.placeMessage(a.messageId, targets, { rework: true }))
        throw new Error(`Message ${a.messageId} has no time left to place.`);
      return this.publish();
    }
    const lead = agents.lead();
    const last = lead && repos.messages.latest(lead.id, 'fromPerson');
    const wrote = this.person.wroteAt() ?? (last && writtenAt(last));
    for (const i of a.issues) {
      this.noLongerWaits(i);
      // A message from before the issue was last done is about that entry, not new work.
      if (wrote === undefined || !this.person.doneSince({ issueId: i.id }, wrote)) this.leadOn(i.id);
    }
    if (this.person.replying()) this.person.say(targets);
    // Their message's reply has ended (a usage limit cut it off, say).
    else if (last) this.person.placeMessage(last.id, targets);
    this.publish();
  }

  private noLongerWaits(issue: IssueRef): void {
    this.deps.repos.issueTime.upsertIssue(issue);
    this.deps.repos.issueTime.setWaiting(issue.id, null);
  }

  /** The majordomo's reply under way is about the issue, from here. */
  private leadOn(issueId: string): void {
    const now = this.now();
    this.leadTurn.add(issueId);
    const lead = this.deps.agents.lead();
    const work = lead && this.working.get(lead.id);
    if (work?.on.has(issueId)) return;
    if (lead && work) this.startOn(lead.id, issueId, now);
    // Between replies, or held by a server: it still opens the issue.
    else this.deps.repos.issueTime.addAgentTime(issueId, now, now);
  }

  /** The majordomo was told about the issue (plans in, a task done): it waits on the person. */
  waitsOnPerson(issue: IssueRef): void {
    this.deps.repos.issueTime.upsertIssue(issue);
    this.deps.repos.issueTime.setWaiting(issue.id, this.now());
    this.leadNext.add(issue.id);
    this.publish();
  }

  /** Time the app couldn't see (or shouldn't have counted), added or taken off by hand. */
  adjust(issueId: string, minutes: number): void {
    const { issueTime } = this.deps.repos;
    if (!issueTime.issue(issueId)) throw new Error(`No issue ${issueId}.`);
    const now = this.now();
    const open = issueTime.open(issueId);
    const { agents, uat } = this.lives(now)(issueId);
    const total = totalMs([...open.spans, ...agents], [...open.exactSpans, ...uat]) + open.adjustMs;
    // Taking off more than there is would hide time added later.
    const ms = Math.max(minutes * 60_000, -total);
    if (ms === 0) return;
    issueTime.addManual(issueId, now, ms);
    this.publish();
  }

  /**
   * The issue is done: its open time becomes an entry, one Harvest entry per
   * day. Returns what the majordomo should log, or says there's nothing.
   */
  async done(issueId: string, by: DoneBy): Promise<string> {
    const { repos, agents } = this.deps;
    const issue = repos.issueTime.issue(issueId);
    if (!issue) throw new Error(`The app has no time for ${issueId}.`);
    // The person's: the Done button is their response to it, and what the majordomo is replying to
    // goes in with it, if that's about it.
    if (by === 'person') {
      this.active();
      this.person.respond([issueId], this.now());
    }
    // Once logged, time spent waiting on a server can't come off any more: last chance to find one.
    this.save();
    const before = repos.issueTime.lastCompletedAt(issueId);
    await Promise.all(repos.issueTime.waitedOn(issueId).map((id) => agents.checkServing(id)));
    const logged = `${issueId} has no time open (it was already logged when it was done, or none was kept), so there's nothing to log.`;
    // Done by the other (the person's button, or the majordomo) while this looked: what's open since is rework.
    if (repos.issueTime.lastCompletedAt(issueId) !== before) return logged;
    const now = this.now();
    this.person.closing(issueId, by === 'majordomo');
    // Its UAT timer's time goes in, and it stops: testing it is over.
    if (repos.issueTime.uatTimer()?.issueId === issueId) this.endUat(now);
    // Agents still on it: their time so far goes in.
    const still: string[] = [];
    for (const [agentId, { on }] of this.working) {
      if (!on.has(issueId)) continue;
      this.count(agentId, issueId, now);
      on.delete(issueId);
      if (agents.get(agentId)?.role !== 'lead') still.push(agentId);
    }
    // The majordomo logging it isn't working on it any more.
    this.leadTurn.delete(issueId);
    this.leadNext.delete(issueId);
    const open = repos.issueTime.open(issueId);
    // No time open and not in flight (say, the Done button, then the majordomo closing it in
    // Linear): nothing to record. In flight, it's recorded even with no time: the entry is
    // what ends its time in flight in its room.
    if (
      !open.spans.length &&
      !open.exactSpans.length &&
      !open.adjustMs &&
      !repos.delegations.issuesInFlight().some((f) => f.issue?.id === issueId)
    ) {
      return logged;
    }
    const days = byDay(open.spans, open.adjustMs, now, open.exactSpans);
    const entry = repos.issueTime.complete(issueId, now, days);
    repos.issueTime.setWaiting(issueId, null);
    this.deps.onDone?.(refOf(issue));
    // A worker that keeps going is reworking it. (The majordomo, logging it, isn't.)
    for (const agentId of still) this.startOn(agentId, issueId, now);
    this.publish();
    const text = logText(issue, entry, by);
    if (by === 'majordomo') {
      repos.issueTime.markSent(entry.id, now);
      return text;
    }
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo to log it.');
    this.send(lead.id, entry.id, text, (at) => repos.issueTime.markSent(entry.id, at));
    return text;
  }

  /** Entries the majordomo never got (the app quit, or sending failed): hand them over now. */
  resendUnsent(): void {
    const { issueTime, personTime } = this.deps.repos;
    const lead = this.deps.agents.lead();
    if (!lead) return;
    for (const entry of issueTime.unsent()) {
      const issue = issueTime.issue(entry.issueId);
      if (!issue) continue;
      this.send(lead.id, entry.id, logText(issue, entry, 'person'), (at) => issueTime.markSent(entry.id, at));
    }
    for (const entry of personTime.entries()) if (entry.sentAt === null) this.sendBusiness(lead.id, entry);
  }

  /**
   * Once a day, as the person starts it: the Business Operations time from
   * before today goes to the majordomo to log, with the messages of theirs
   * from before today that are still unplaced, in case it can tell. It's asked
   * about each once, however late its reply to it ended.
   */
  private handOver(now: number): void {
    const { personTime } = this.deps.repos;
    const today = midnight(now);
    const lead = this.deps.agents.lead();
    if (this.handedOver === today || !lead) return;
    this.handedOver = today;
    const last = personTime.entries(1)[0];
    if (last && last.createdAt >= today) return;
    const days = personTime.business().flatMap(({ client, spans }) =>
      byDay(
        [],
        0,
        now,
        spans.filter(([, e]) => e <= today),
      ).map((d) => ({ client, ...d })),
    );
    const asks = this.unplaced(null).flatMap((u) => (u.at < today ? [u.messageId] : []));
    if (days.length || asks.length) this.sendBusiness(lead.id, personTime.handOver(now, today, days, asks));
  }

  private sendBusiness(leadId: string, entry: BusinessEntry): void {
    const { personTime } = this.deps.repos;
    const text = businessText(entry, this.unplaced(entry.id));
    if (text) this.send(leadId, entry.id, text, (at) => personTime.markSent(entry.id, at));
    // Its messages were all placed since.
    else personTime.markSent(entry.id, this.now());
  }

  /** The person's and agents' work so far counts (the app is closing). */
  close(): void {
    clearInterval(this.saver);
    this.person.close(this.now());
    this.save();
    this.endUat(this.now());
    this.working.clear();
    this.unsubscribe?.();
  }

  /**
   * Hands the majordomo an entry. Not awaited: it waits while the majordomo is
   * mid-reply. If it never gets there, it's sent again on the next start.
   */
  private send(leadId: string, entryId: string, text: string, sent: (at: number) => void): void {
    if (this.sending.has(entryId)) return;
    this.sending.add(entryId);
    this.deps.agents
      .send(leadId, text, { from: APP_SENDER })
      .then(() => sent(this.now()))
      .catch(() => undefined)
      .finally(() => this.sending.delete(entryId));
  }

  /** The agent's time on the issue since it was last saved counts. */
  private count(agentId: string, issueId: string, now: number): void {
    const w = this.working.get(agentId);
    const since = w?.on.get(issueId);
    // Saved this very moment: there's nothing to add.
    if (!w || since === undefined || since === now) return;
    this.deps.repos.issueTime.addAgentTime(issueId, since, now, w.waits ? agentId : null);
  }

  /** The agent counts on the issue from now: it opens a done one again (rework), and shows it ticking. */
  private startOn(agentId: string, issueId: string, now: number): void {
    const w = this.working.get(agentId);
    if (!w) return;
    w.on.set(issueId, now);
    this.deps.repos.issueTime.addAgentTime(issueId, now, now, w.waits ? agentId : null);
  }

  /** Whether the agent works, only waits, or neither, in that status. */
  private does(agent: Agent, status: AgentStatus): 'works' | 'waits' | null {
    if (WORKING.has(status)) return this.deps.agents.turnDoes(agent.id);
    // Not the majordomo's: its time is per reply, for the issues that reply is about. Counted past the
    // reply's end, those would keep counting while it moved on to others.
    return status === 'waiting_background' &&
      agent.role !== 'lead' &&
      this.deps.agents.backgroundWorks(agent.id)
      ? 'waits'
      : null;
  }

  private status(agentId: string, status: AgentStatus, now = this.now()): void {
    this.statuses.set(agentId, status);
    const was = this.working.get(agentId);
    const agent = this.deps.agents.get(agentId);
    const does = agent ? this.does(agent, status) : null;
    if (agent && does) {
      const waits = does === 'waits';
      if (was?.waits === waits) return;
      if (was) {
        // Still on the same issues, its time now of the other kind.
        for (const id of was.on.keys()) this.count(agentId, id, now);
        this.working.set(agentId, { waits, on: new Map() });
        for (const id of was.on.keys()) this.startOn(agentId, id, now);
        return;
      }
      if (agent.role === 'lead' && !this.leadInTurn) {
        // A new reply: about the reports it's been sent since its last one.
        this.leadInTurn = true;
        this.leadTurn = new Set(this.leadNext);
        this.leadNext.clear();
      }
      const issues = agent.role === 'lead' ? [...this.leadTurn] : [this.issueOf(agentId)];
      const on = new Map<string, number>();
      this.working.set(agentId, { waits, on });
      for (const id of issues) if (id) this.startOn(agentId, id, now);
      if (on.size) this.publish();
      return;
    }
    if (!was) return;
    for (const id of was.on.keys()) this.count(agentId, id, now);
    this.working.delete(agentId);
    if (was.on.size) this.publish();
  }

  /** The issue of the agent's latest task from the majordomo, if it named one. */
  private issueOf(agentId: string): string | null {
    const d = this.deps.repos.delegations.list({ workerAgentId: agentId })[0];
    if (!d?.issue) return null;
    this.deps.repos.issueTime.upsertIssue(d.issue);
    return d.issue.id;
  }

  /**
   * Work under way on each issue, up to now: agents' joins across gaps, the UAT
   * timer's doesn't (see spans.ts). Reads the timer once, for all the issues asked about.
   */
  private lives(now: number): (issueId: string) => { agents: Span[]; uat: Span[] } {
    const t = this.deps.repos.issueTime.uatTimer();
    const uat = this.timerSpans(t, now);
    return (issueId) => ({ agents: this.agentSpans(issueId, now), uat: t?.issueId === issueId ? uat : [] });
  }

  /** What agents working on it now have done since their last save. */
  private agentSpans(issueId: string, now: number): Span[] {
    return [...this.working.values()].flatMap(({ on }) => {
      const since = on.get(issueId);
      return since === undefined ? [] : [[since, now] as Span];
    });
  }

  /** The UAT timer's time not saved yet, as `saveUat` will count it. */
  private timerSpans(t: UatTimer | null, now: number): Span[] {
    if (!t) return [];
    const end = uatEnd(t, now);
    // Still running (not cut off by sleep or the cap): live even just after a save, so the time keeps growing.
    return end === now || end > t.lastSeenAt ? [[t.lastSeenAt, end]] : [];
  }

  private publish(): void {
    this.deps.hub.publish({
      type: 'time-changed',
      issues: this.list(),
      uat: this.uat(),
      away: this.settleAways(),
      own: this.own(),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** What a time away's offer on an issue is worked out from. */
interface OfferFacts {
  all: AllActivity;
  open: OpenTime;
  agents: Span[];
  uat: Span[];
}

/** Where what can count of a time away ends: when the person came back, or AWAY_MAX_MS after they left. */
function countEnd(a: Pick<AwayRecord, 'startAt' | 'endAt'>): number {
  return Math.min(a.endAt, a.startAt + AWAY_MAX_MS);
}

/** Enough of the person's message to tell which it is. */
function quoteOf(m: ChatMessage): string {
  const text = messageText(m).trim();
  return text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX)}…` : text;
}

function logText(issue: IssueRef, entry: IssueEntry, by: DoneBy): string {
  const head =
    by === 'person'
      ? `The person marked ${issue.id} "${issue.title}" done in the app, which has closed its time: don't call issue_done for it. Set it to its team's completed status in Linear if it isn't already.`
      : `${issue.id} is done.`;
  if (!entry.days.length) return `${head} No time was kept for it, so there's nothing to log.`;
  return [
    `${head} Log its time to Harvest now, one entry per line, on the date given, as your instructions say:`,
    ...entry.days.map((d) => `- ${issue.id} "${issue.title}" (${issue.url}): ${d.hours} h on ${d.date}`),
  ].join('\n');
}

/** Null: there's nothing to log or ask about. */
function businessText(entry: BusinessEntry, unplaced: OwnTime['unplaced']): string | null {
  const parts = [];
  if (entry.days.length) {
    parts.push(
      [
        'The person’s Business Operations time in the app (on no issue), by client. Log it to Harvest now, one entry per line, on the date given, as your instructions say:',
        ...entry.days.map((d) => `- ${d.client ?? 'No client (their own)'}: ${d.hours} h on ${d.date}`),
      ].join('\n'),
    );
  }
  if (unplaced.length) {
    parts.push(
      [
        "The app doesn't know what these messages of the person's were about, so their time is on nothing yet. Where you can tell, say so with about_issue, with the message's id; leave the others, as the person can place them on the Time page:",
        ...unplaced.map((u) => `- message ${u.messageId} (${dayOf(u.at)}): "${u.text}"`),
      ].join('\n'),
    );
  }
  return parts.length ? parts.join('\n\n') : null;
}
