// Keeps the time per Linear issue, for Harvest (the person's rules, ME-224
// "model D"; the rule itself is spans.ts):
// - An agent runs on an issue while it works on it, and a worker while it
//   waits on work it runs in the background, until that ends (not while it
//   waits on a permission prompt, is queued or idle). Waiting on nothing but a
//   server or a watcher isn't work: once one is found, what was counted since
//   it started comes off, unless it's been logged (agents/waits.ts).
//   The majordomo runs only for the issues its reply is about: its report on
//   the issue, or a message it says is about it (place_message, plan,
//   delegate, issue_done).
// - Agents' runs never bill by themselves: a minute with agents running bills
//   while the person is at the desk (and a short fading tail after), split
//   evenly across the issues agents run on (desk time).
// - The person's own minutes (hands-on) count in one place only
//   (person-time.ts): the issue whose chat or thread they have open, or the
//   one they respond to next, or Business Operations. This file tells it what
//   they do that's a response: a message, an answer or a click about an issue.
// - Business Operations time goes to the majordomo to log once a day, per
//   client, as the person starts their day; under 0.1 h waits for more, until
//   its month ends.
// - The person's UAT timer counts while it runs (one at a time, on one issue),
//   for testing done outside the app. It has no idle cutoff, but stops itself
//   after UAT_MAX_MS, and on sleep, a hang or a crash counts only up to the last
//   moment the app knew it was running (uatEnd).
// - Back after over IDLE_MS with no input, the app asks one question: testing
//   (the UAT timer ran), at my desk (an agent ran), working on an issue, or
//   away. Each counts all of the gap, or a part of it from when they left; the
//   tail fades from where that ends. Anything but testing cuts the UAT timer
//   back to their last input.
// - When the issue is done, its time goes to the majordomo to log: one Harvest
//   entry per calendar month, dated the day it's done (an earlier month's, the
//   last day worked in it). Work after that is rework: added to that month's
//   entry if it isn't invoiced yet, else an entry of its own.

import { rebillWith, type Repos } from '../db';
import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { EventHub } from '../events/event-hub';
import type { AgentStatus } from '../../shared/agent-events';
import { midnight } from '../../shared/days';
import {
  AWAY_MAX_MS,
  AWAY_MIN_MS,
  AWAY_STEPS,
  SAVE_EVERY_MS,
  issueKey,
  sameIssue,
  uatEnd,
  type Agent,
  type AwayOffer,
  type BusinessEntry,
  type ChatMessage,
  type DayTime,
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
import type { AwayRecord, KnownIssue, UatCut } from '../db';
import {
  IDLE_MS,
  JOIN_MS,
  dayMs,
  dayOf,
  deskRateAt,
  deskTime,
  firstOf,
  hours,
  intersect,
  joined,
  lengthMs,
  monthLines,
  subtract,
  sumMs,
  union,
  type AgentRun,
  type DeskTime,
  type Span,
} from './spans';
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
  /** Threads about no issue (by id): the time waits on each until it gets one. */
  threads?: string[];
  /** An earlier message, whose time is still unplaced; unset: the one it's replying to. */
  messageId?: string;
}

/** Business Operations time for a client under this (0.1 h) waits for more before it's handed over. */
const BUSINESS_MIN_MS = 6 * 60_000;

/** Midnight starting `at`'s month, local. */
const startOfMonth = (at: number) => {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
};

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
  private unrebill: (() => void) | undefined;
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
        const roomId =
          kind === 'agent'
            ? deps.agents.get(id!)?.roomId
            : kind === 'room'
              ? id
              : kind === 'thread'
                ? deps.repos.threads.get(id!)?.roomId
                : null;
        return (roomId && deps.clientOf?.(roomId)) || null;
      },
      threadOf: (threadId) => {
        const t = deps.repos.threads.get(threadId);
        return t ? { issueId: t.issueId, billClient: t.billClient, crew: t.crew } : null;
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
        // Fewer runs then: logged ones' share of those minutes grows.
        this.rebill(Math.min(...serverTime.map(([s]) => s)), () =>
          deps.repos.issueTime.removeWaiting(agentId, serverTime),
        );
      }
      const status = this.statuses.get(agentId);
      if (status) this.status(agentId, status, now);
      if (serverTime.length) this.publish();
    });
  }

  /** Settles what the last run left, then keeps the time. Not on a folder on hold (app.ts). */
  start(): void {
    const { repos, hub } = this.deps;
    // First: placing what a crash left can loosen held time.
    this.unrebill = rebillWith(repos.db, (from, change) => this.rebill(from, change));
    const now = this.now();
    repos.issueTime.started(now);
    // Messages whose reply a crash cut off.
    this.person.settleLeft((id) => {
      const m = repos.messages.get(id);
      const on = m && this.writtenOn(m);
      return on?.issue ? [{ issueId: on.issue.id }] : on?.threadId ? [{ threadId: on.threadId }] : [];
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
    // A Done held when the app closed may have been settled by the close itself (PersonTime.close counts
    // it as input): nothing else would log it until something publishes. Sent by resendUnsent, as
    // every handover at a start is, once the majordomo is up and logins are known.
    this.logHeld(false);
    this.saver = setInterval(() => this.save(), SAVE_EVERY_MS);
    this.saver.unref?.();
  }

  /**
   * Saves agents' work so far; each picks up from now (the spans join up
   * again). While they work, the window is sent how fast desk time grows now,
   * as the person going idle or hands-on changes it.
   */
  save(now = this.now()): void {
    // What the app's been closed for, after a crash, starts no earlier than this (IssueTimeRepo.started).
    this.deps.repos.issueTime.ran(now);
    this.person.clockAt(now);
    for (const [agentId, { on }] of this.working) {
      for (const id of on.keys()) {
        this.count(agentId, id, now);
        on.set(id, now);
      }
    }
    this.saveUat(now);
    if (this.working.size) this.publish();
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
    issue = refOf(issue);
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
    const issue =
      (known && { id: known.id, title: known.title, url: known.url }) ??
      (ask.kind === 'question' ? ask.settle?.issue : undefined) ??
      repos.delegations.list({ workerAgentId: ask.agentId })[0]?.issue;
    return issue ? refOf(issue) : null;
  }

  /** Starts the UAT timer on an issue the person picked (pick). */
  startUatOn(issueId: string): IssueRef {
    issueId = issueKey(issueId);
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
    const clocks = this.clocks(
      issues.map((i) => i.id),
      now,
    );
    return issues.map((issue) => {
      const c = clocks.get(issue.id)!;
      return {
        issue: refOf(issue),
        handsOnMs: c.handsOnMs,
        deskMs: c.deskMs,
        share: c.share,
        uatMs: c.uatMs,
        awayMs: c.awayMs,
        adjustMs: c.adjustMs,
        totalMs: sumMs(c.days),
        asOf: now,
        growing: c.share > 0 || c.timing,
        working: c.running,
        waiting: issue.waitingSince !== null,
      };
    });
  }

  /**
   * Each open issue's time as it stands at `now` (spans.ts, model D): its
   * hands-on minutes, its share of desk time, per day, with what's under way
   * (agents working, the UAT timer) up to now. `held`: UAT time left out (unconfirmedUat).
   * `logging`: its desk time only up to the person's last input (confirmed).
   */
  private clocks(
    ids: readonly string[],
    now: number,
    held: readonly Span[] = [],
    logging = false,
  ): Map<string, IssueClock> {
    const { issueTime } = this.deps.repos;
    const opens = issueTime.openOf(ids, true);
    const t = issueTime.uatTimer();
    const uat = this.timerSpans(t, now);
    const live = this.liveRuns(now);
    const inputs = issueTime.deskInputs(Math.min(...live.map((r) => r.span[0])));
    const runs = [...inputs.runs, ...live];
    const handsOn = [...inputs.handsOn, ...uat];
    const desk = deskTime(logging ? this.confirmed(runs, inputs.present) : runs, handsOn, inputs.present);
    // The timer runs on past now: they're hands-on now, so agents' desk time doesn't grow.
    const rate = deskRateAt(
      now,
      [...inputs.handsOn, ...uat.map(([s]): Span => [s, Infinity])],
      inputs.present,
    );
    const running = new Set(
      live.filter((r) => r.span[1] > r.span[0] || r.span[0] === now).map((r) => r.issueId),
    );
    return new Map(
      ids.map((id) => {
        const open = opens.get(id)!;
        const timing = sameIssue(t?.issueId, id) ? uat : [];
        const handsOn = subtract(union([...open.exactSpans, ...timing]), held);
        const own = new Map(desk.get(id));
        for (const [date, ms] of open.deskDays) own.set(date, (own.get(date) ?? 0) + ms);
        return [
          id,
          {
            days: dayMs(handsOn, own, open.adjustMs, now),
            runDesk: new Map(desk.get(id)),
            handsOnMs: lengthMs(handsOn),
            deskMs: sumMs(own),
            share: running.has(id) ? rate / running.size : 0,
            running: running.has(id),
            timing: timing.length > 0,
            uatMs: lengthMs(union([...open.uatSpans, ...timing])),
            awayMs: lengthMs(union(open.awaySpans)),
            adjustMs: open.adjustMs,
          },
        ];
      }),
    );
  }

  /** Today so far (all the time worked today, logged or not), and every entry, newest first. */
  history(): TimeHistory {
    const { issueTime, personTime } = this.deps.repos;
    const now = this.now();
    const all = issueTime.entries();
    const known = issueTime.issues(all.map((e) => e.issueId));
    const entries = all.flatMap((e) => {
      const issue = known.get(e.issueId);
      return issue ? [{ ...e, issue: refOf(issue) }] : [];
    });
    return {
      today: { date: dayOf(now), hours: hours(this.todayMs(now)) },
      entries,
      // One with no time only asked the majordomo about unplaced messages.
      business: personTime.entries().filter((e) => e.days.length),
      clients: personTime.clients(),
    };
  }

  /**
   * What today bills so far, logged or not: the person's own minutes, desk
   * time on every issue, and time added or taken off by hand today. (An entry
   * holds a month's time on one line, so its lines can't say this.)
   */
  private todayMs(now: number): number {
    const { issueTime } = this.deps.repos;
    const today = midnight(now);
    const uat = this.timerSpans(issueTime.uatTimer(), now);
    const inputs = issueTime.deskInputsFrom(today);
    // Logged runs too: today is all of it.
    const runs = [...inputs.runs, ...this.liveRuns(now)].map((r) => ({ ...r, open: true }));
    const handsOn = [...inputs.handsOn, ...uat];
    const date = dayOf(now);
    let ms = lengthMs(intersect(handsOn, [[today, now]])) + issueTime.adjustedSince(today);
    for (const days of deskTime(runs, handsOn, inputs.present).values()) ms += days.get(date) ?? 0;
    return Math.max(0, ms);
  }

  /** Agents at work now, each issue they're on a run up to `now`. */
  private liveRuns(now: number): AgentRun[] {
    return [...this.working.values()].flatMap(({ on }) =>
      [...on].map(([issueId, since]): AgentRun => ({ issueId, span: [since, now], open: true })),
    );
  }

  /**
   * The desk time logged runs bill now (spans.ts deskTime, with the logged
   * ones its open runs), for runs from IDLE_MS before `from` on: a change to
   * the person's time from `from` changes no share before that.
   */
  private loggedDesk(from: number, now: number): DeskTime {
    const { issueTime } = this.deps.repos;
    const inputs = issueTime.deskInputsFrom(from - IDLE_MS);
    const runs = [...inputs.runs, ...this.liveRuns(now)].map((r) => ({ ...r, open: !r.open }));
    const handsOn = [...inputs.handsOn, ...this.timerSpans(issueTime.uatTimer(), now)];
    return deskTime(this.confirmed(runs, inputs.present), handsOn, inputs.present);
  }

  /**
   * Runs as far as their desk time can be billed yet: while the person is
   * known present (their last input, or at their desk). Not the UAT timer:
   * it runs on with no input, and its time since their last waits for them too
   * (unconfirmedUat). What
   * they bill after (spans.ts, the tail) waits for their next input to say
   * what they did (PersonTime.input: hands-on, at their desk, or away).
   * Billed before, it would come off again with no claim once hands-on time
   * elsewhere took it, and an invoiced entry keeping it would bill it twice
   * (rule 8).
   */
  private confirmed(runs: readonly AgentRun[], present: readonly Span[]): AgentRun[] {
    const upTo = Math.max(this.deps.repos.issueTime.lastSeen() ?? -Infinity, ...present.map(([, e]) => e));
    return runs.map((r) => ({ ...r, span: [r.span[0], Math.max(r.span[0], Math.min(r.span[1], upTo))] }));
  }

  /**
   * What the person said about their time from `from` on changes the desk
   * time of issues already logged (rule 8: each minute bills once, and none
   * is lost): `change` makes it, then bill has their logged runs bill it.
   * `claim`: the issue whose counted time the change adds or takes back.
   * What was still to bill before it (a change that didn't bill) isn't the
   * claim's: that's billed first, with none.
   */
  private rebill<T>(from: number, change: () => T, claim: string | null = null): T {
    return this.deps.repos.db.transaction(() => {
      if (claim !== null) this.bill(from);
      const out = change();
      this.bill(from, claim);
      return out;
    })();
  }

  /**
   * What logged runs bill as desk time now, from the day IDLE_MS before `key`
   * on (presence joins across that), against what was logged and reworked
   * (billedDesk): the difference is rework, to log onto or take off their
   * entries (reworkDesk), as the change `key`'s. Against what was logged, not
   * what the runs billed before the change: one that changed it without
   * billing is caught up here, not counted again by every one after.
   */
  private bill(key: number, claim: string | null = null): void {
    const since = midnight(key - IDLE_MS);
    const from = dayOf(since);
    const now = this.loggedDesk(since, this.now());
    for (const days of now.values()) for (const date of [...days.keys()]) if (date < from) days.delete(date);
    this.billDesk(this.deps.repos.issueTime.billedDesk(since), now, key, claim);
  }

  /** Bills what changed as the change `key`'s (reworkDesk): a time away's start, or where held time went loose. */
  private billDesk(before: DeskTime, after: DeskTime, key: number, claim: string | null = null): void {
    const { issueTime } = this.deps.repos;
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const [was, is] = [before.get(id), after.get(id)];
      for (const date of new Set([...(was?.keys() ?? []), ...(is?.keys() ?? [])])) {
        const ms = (is?.get(date) ?? 0) - (was?.get(date) ?? 0);
        if (Math.round(ms)) issueTime.reworkDesk(id, date, ms, key, claim);
      }
    }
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

  /**
   * What the window shows: a panel (`roomId`: the room's page, `threadId`: the
   * thread, if it's that), else the agent's chat.
   */
  setViewing(
    agentId: string | null,
    focused: boolean,
    panel: Panel | null = null,
    roomId: string | null = null,
    threadId: string | null = null,
  ): void {
    this.focused = focused;
    // Not presence: the app changes the view by itself too (an archived agent's chat falls back to
    // the majordomo's), and the person coming back always moves the mouse or types, which
    // personActive hears. With another window in front, the app is still on the same thing.
    this.person.look(this.viewOf(agentId, panel, roomId, threadId), this.now());
  }

  private viewOf(
    agentId: string | null,
    panel: Panel | null,
    roomId: string | null,
    threadId: string | null,
  ): View {
    switch (panel) {
      case 'time':
      case 'settings':
        return 'estate';
      case 'needs-you':
        return 'needs-you';
      case 'thread':
        return threadId ? `thread:${threadId}` : 'majordomo';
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
   * that waited), in any view. Back after over IDLE_MS away, that's a time
   * away to ask about if there's something in it to bill: the UAT timer's
   * time, or, with an agent at work in it, some of it left to count. With no
   * agent at work, nothing ran up any time, so there's nothing to ask.
   */
  private active(at = this.now()): void {
    const now = this.now();
    const away = this.person.input(Math.min(at, now));
    if (away) {
      const [startAt, endAt] = away;
      const a = { startAt, endAt, uatAnsweredAt: null };
      if (
        this.timing(a, now) ||
        (this.agentRanIn(startAt, this.countEnd(a)) && lengthMs(this.free(a, now)) >= AWAY_MIN_MS)
      )
        this.deps.repos.issueTime.addAway(startAt, endAt);
    }
    this.handOver(now);
  }

  /**
   * The person's message reached an agent: about that agent's issue. An answer
   * to its ask isn't: respondToAsk counts the person answering (once, and not as
   * rework), and one the majordomo passed on was its work. To the majordomo,
   * it's about what the majordomo says (place_message), or the ask it answers
   * from its form.
   */
  private wrote(m: ChatMessage): void {
    const agent = this.deps.agents.get(m.agentId);
    if (!agent) return;
    if (agent.role !== 'lead') {
      if (this.deps.repos.threadLinks.of(m.id).some((l) => l.role === 'answers')) return;
      return this.respondTo([this.issueOf(agent.id)], { rework: true });
    }
    const at = Math.min(writtenAt(m), this.now());
    this.active(at);
    const { issue, threadId } = this.writtenOn(m);
    if (issue) {
      // The reply it starts is about it.
      this.noLongerWaits(issue);
      this.leadNext.add(issue.id);
    }
    this.person.toMajordomo(m.id, at, issue ? [issue.id] : [], threadId);
    this.publish();
  }

  /**
   * What the person's message to the majordomo from Needs-you or a thread is
   * about: the issue of the ask it answers, else of the thread the ask (or,
   * answering none, the message) is in; a thread on no issue holds its time
   * (person-time's onThread).
   */
  private writtenOn(m: ChatMessage): { issue: IssueRef | null; threadId?: string } {
    const { threadLinks, asks, threads, issueTime } = this.deps.repos;
    const links = threadLinks.of(m.id);
    const askId = links.find((l) => l.role === 'answers')?.askId;
    const ask = askId && asks.get(askId);
    const issue = ask && this.askIssue(ask);
    if (issue) return { issue };
    // An ask about no issue: its time waits in its thread, as one written there does.
    const threadId = ask ? ask.threadId : links.find((l) => l.role === 'in')?.threadId;
    const thread = threadId ? threads.get(threadId) : undefined;
    if (!thread) return { issue: null };
    const known = thread.issueId ? issueTime.issue(thread.issueId) : undefined;
    return known
      ? { issue: { id: known.id, title: known.title, url: known.url } }
      : { issue: null, threadId: thread.id };
  }

  /**
   * The person did something about these issues (null: something on none, so
   * their time waits for what they do next). Only what starts work on a done
   * one (`rework`) opens it again.
   */
  respondTo(issueIds: ReadonlyArray<string | null | undefined>, opts: { rework?: boolean } = {}): void {
    this.active();
    this.person.respond(issueIds.filter((id): id is string => Boolean(id)).map(issueKey), this.now(), opts);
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

  /** A time away but for when the app was closed: they weren't away from it then, it wasn't there. */
  private openIn(a: Pick<AwayRecord, 'startAt' | 'endAt'>): Span[] {
    return subtract([[a.startAt, a.endAt]], this.deps.repos.issueTime.closedIn(a.startAt, a.endAt));
  }

  /** What of a time away can count ends here: its end, or once AWAY_MAX_MS of it had the app open. */
  private countEnd(a: Pick<AwayRecord, 'startAt' | 'endAt'>): number {
    const open = this.openIn(a);
    return lengthMs(open) > AWAY_MAX_MS ? firstOf(open, AWAY_MAX_MS).at(-1)![1] : a.endAt;
  }

  private openAways(): { shown: TimeAway[]; over: string[] } {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    const over: string[] = [];
    const shown = issueTime.openAways().flatMap((a): TimeAway[] => {
      const { leftMs, offers, testing, desk } = this.assess(a, now);
      // Nothing left to count or say. Time counted and not logged keeps it shown (falls through), so
      // the person can still undo until they say they're done with it.
      if (!testing && leftMs < AWAY_MIN_MS && !offers.some((o) => o.countedMs > 0) && !desk?.countedMs) {
        if (
          issueTime.awayCountedIn(a.startAt, a.endAt) ||
          this.deps.repos.personTime.deskIn(a.startAt, a.endAt).length
        )
          over.push(a.id);
        return [];
      }
      const awayMs = lengthMs(this.openIn(a));
      return [
        {
          id: a.id,
          startAt: a.startAt,
          endAt: a.endAt,
          awayMs,
          countMs: Math.min(awayMs, AWAY_MAX_MS),
          leftMs,
          offers,
          testing,
          desk,
        },
      ];
    });
    return { shown, over };
  }

  /**
   * What a time away (stored or not yet) can count: on each issue the person
   * may pick, at their desk (if an agent ran then), and what the UAT timer
   * counted in it, if they haven't said whether that was testing.
   */
  private assess(
    a: Pick<AwayRecord, 'startAt' | 'endAt' | 'uatAnsweredAt'>,
    now: number,
  ): Pick<TimeAway, 'leftMs' | 'offers' | 'testing' | 'desk'> {
    const { issueTime } = this.deps.repos;
    const free = this.free(a, now);
    // The issues the person left from and came back to: what they were on within a moment of
    // either end (JOIN_MS, as activity that close is stored as one span).
    const suggested = issueTime.issuesAround(a.startAt, a.endAt, JOIN_MS);
    const picks = this.pickable(suggested);
    const opens = issueTime.openOf(picks.map((p) => p.issue.id));
    const offers = picks.map(
      (p) => this.offer(p, a, free, suggested.includes(p.issue.id), opens.get(p.issue.id)!.awaySpans).offer,
    );
    const t = this.timing(a, now);
    const known = t && issueTime.issue(t.issueId);
    const uatMs = t ? lengthMs(t.spans) : 0;
    const desk = union(this.deps.repos.personTime.deskIn(a.startAt, a.endAt));
    return {
      leftMs: lengthMs(free),
      offers,
      testing: known ? { issue: refOf(known), ms: uatMs, minutes: steps(uatMs) } : null,
      desk: this.agentRanIn(a.startAt, this.countEnd(a))
        ? {
            maxMs: lengthMs(free),
            minutes: steps(lengthMs(free)),
            countedMs: this.deskOpen(a, desk) ? lengthMs(desk) : 0,
          }
        : null,
    };
  }

  /**
   * The UAT timer's time in a time away (saved or under way), if the person
   * hasn't said whether it was testing: on the issue it ran on last.
   */
  private timing(
    a: Pick<AwayRecord, 'startAt' | 'endAt' | 'uatAnsweredAt'>,
    now: number,
  ): { issueId: string; spans: Span[] } | null {
    if (a.uatAnsweredAt !== null) return null;
    const { issueTime } = this.deps.repos;
    const gap: Span[] = [[a.startAt, a.endAt]];
    const t = issueTime.uatTimer();
    const live = t ? intersect(this.timerSpans(t, now), gap) : [];
    const saved = issueTime.uatIn(a.startAt, a.endAt);
    const issueId = live.length ? t!.issueId : saved?.issueId;
    if (!issueId) return null;
    const spans = union([...live, ...(saved && sameIssue(saved.issueId, issueId) ? saved.spans : [])]);
    return lengthMs(spans) >= AWAY_MIN_MS ? { issueId, spans } : null;
  }

  /**
   * The person answered a time away with anything but "testing": the UAT
   * timer's time from when they left wasn't testing. It comes off, cut back
   * to their last input (cutUat). What logged runs bill more for it needs no
   * claim: a claim only says who gives up time taken off (settle).
   */
  private notTesting(a: AwayRecord, now: number): void {
    const { issueTime } = this.deps.repos;
    if (a.uatAnsweredAt !== null) return;
    const t = this.timing(a, now);
    this.rebill(a.startAt, () =>
      issueTime.answerUat(a.id, now, t && this.cutUat(a, t.issueId, a.startAt, now)),
    );
  }

  /**
   * An answer to the time away was undone, and nothing else counts from it
   * any more (the caller knows): the UAT time that answer took off
   * (notTesting) comes back, and it's asked about again, as before the
   * answer. What logged runs bill less for it is the UAT issue's claim: with no claim, an invoiced entry keeping those minutes would
   * bill them with the UAT time too (rule 8).
   */
  private unanswered(a: AwayRecord, now: number): void {
    this.rebill(a.startAt, () => this.deps.repos.issueTime.unanswerUat(a.id, now), a.uatCut?.issueId ?? null);
  }

  /**
   * Makes an answer to a time away (`change`), billed as if the desk time
   * Undo of "At my desk" took off it (deskUndone) were still there: logged
   * entries may keep what that billed (invoiced), so what this answer takes
   * of those minutes is its claim. Measured from without it, the Undo's
   * take-off would have no claim, and the minutes would bill twice once an
   * issue counted them (rule 8). Then `undone` (the Undo's desk time still
   * not counted after it) comes off again, with no claim, and is kept for
   * the next answer.
   */
  private answering(a: AwayRecord, change: () => void, undone: readonly Span[] = a.deskUndone): void {
    const { issueTime, personTime } = this.deps.repos;
    // Settled once all of it is made: the desk time put back only to bill it against is no time put back onto a kept entry.
    issueTime.settledOnce(() => {
      if (a.deskUndone.length) this.rebill(a.startAt, () => personTime.add(a.deskUndone, { place: 'desk' }));
      change();
      if (undone.length)
        this.rebill(a.startAt, () => {
          for (const [s, e] of undone) personTime.removeDesk(s, e);
        });
      issueTime.setDeskUndone(a.id, undone);
    });
  }

  /**
   * Takes the UAT timer's time on the issue off from `from`. The run that went
   * on from the time away comes off to its end: if it still runs, it stops.
   * A run started since (or on another issue) is left alone. Returns what it
   * took off, for Undo.
   */
  private cutUat(a: AwayRecord, issueId: string, from: number, now: number): UatCut {
    const { issueTime } = this.deps.repos;
    const timer = issueTime.uatTimer();
    let stopped: UatCut['timer'] = null;
    if (timer && sameIssue(timer.issueId, issueId) && timer.startedAt < a.endAt) {
      const end = this.uatSaved(now);
      issueTime.stopUat(end);
      stopped = { startedAt: timer.startedAt, lastSeenAt: end };
    }
    const run = joined(issueTime.uatOf(issueId, a.endAt), 0).find(([s, e]) => s <= a.endAt && a.endAt <= e);
    const spans = issueTime.dropUat(issueId, from, Math.max(run?.[1] ?? a.endAt, a.endAt));
    return { issueId: issueKey(issueId), spans, timer: stopped };
  }

  /** Saves the UAT timer's time up to now (as saveUat does, quietly); returns where it ends. */
  private uatSaved(now: number): number {
    const { issueTime } = this.deps.repos;
    const t = issueTime.uatTimer();
    if (!t) return now;
    const end = uatEnd(t, now);
    issueTime.uatSeen(end);
    return end;
  }

  /**
   * "Testing <issue>": the UAT timer's time in the time away was testing. All
   * of it stays (the timer runs on), or only its first `minutes`: then the
   * rest comes off and the timer stops where they end, as they tested, then left.
   */
  keepUat(awayId: string, minutes?: number): void {
    const { issueTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    const t = this.timing(a, now);
    if (!t) throw new Error("The UAT timer didn't run while you were away.");
    if (minutes !== undefined) {
      if (!steps(lengthMs(t.spans)).includes(minutes))
        throw new Error(`${minutes} minutes can't be kept of the UAT timer's time away.`);
      const kept = firstOf(t.spans, minutes * 60_000);
      this.answering(a, () => this.rebill(a.startAt, () => this.cutUat(a, t.issueId, kept.at(-1)![1], now)));
    }
    issueTime.answerUat(a.id, now);
    this.publish();
  }

  /**
   * "At my desk": the time away (all it can count, or its first `minutes`)
   * was at the desk, so agents' minutes then bill as desk time. Offered only
   * when an agent ran in it.
   */
  deskAway(awayId: string, minutes?: number): void {
    const { personTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    if (!this.agentRanIn(a.startAt, this.countEnd(a))) throw new Error('No agent ran while you were away.');
    const free = this.free(a, now);
    if (minutes !== undefined && !steps(lengthMs(free)).includes(minutes))
      throw new Error(`${minutes} minutes can't be counted at your desk from that time away.`);
    if (lengthMs(free) < AWAY_MIN_MS) throw new Error("There's none of that time away left to count.");
    const desk = minutes === undefined ? free : firstOf(free, minutes * 60_000);
    this.answering(
      a,
      () => {
        this.notTesting(a, now);
        // What the Undo took off is there already (answering).
        this.rebill(a.startAt, () => personTime.add(subtract(desk, a.deskUndone), { place: 'desk' }));
      },
      subtract(a.deskUndone, desk),
    );
    this.publish();
  }

  /** Whether an agent was at work on an issue between `start` and `end`: its time saved, or at work still. */
  private agentRanIn(start: number, end: number): boolean {
    if (this.deps.repos.issueTime.ranIn(start, end)) return true;
    return [...this.working.values()].some(({ on }) => [...on.values()].some((since) => since < end));
  }

  /**
   * Undoes "at my desk" for a time away still asked about, all of it: what
   * logged entries billed of it comes off them now, as rework (bill), so
   * those minutes can go on another issue and still bill once: the next
   * answer is billed as if it were there still (answering, deskUndone).
   */
  undeskAway(awayId: string): void {
    const { issueTime, personTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    const counted = issueTime.awayCountedIn(a.startAt, a.endAt);
    const desk = personTime.deskIn(a.startAt, a.endAt);
    // The UAT time back first, at the desk still: what it takes of the minutes the desk billed is its claim.
    this.answering(
      a,
      () => {
        if (!counted) this.unanswered(a, now);
      },
      union([...a.deskUndone, ...desk]),
    );
    this.publish();
  }

  /**
   * Whether desk time counted from a time away isn't all logged yet (so Undo
   * is offered, and the time away stays): an agent run under it is open, or
   * rework it billed is. Once both are on entries it's settled, as time
   * counted on an issue is once that's logged (offer's countedMs).
   */
  private deskOpen(a: Pick<AwayRecord, 'startAt'>, desk: readonly Span[]): boolean {
    const { issueTime } = this.deps.repos;
    if (!desk.length) return false;
    if (lengthMs(intersect(desk, issueTime.openRuns(a.startAt, Math.max(...desk.map(([, e]) => e))))))
      return true;
    // Open only while it would log a line (as done has it): rework that rounds or nets to nothing never will be.
    const now = this.now();
    return [...issueTime.deskReworkOf(a.startAt).values()].some((days) => monthLines(days, now).length > 0);
  }

  /**
   * Issues the person can put time on, each once: those in flight in any room,
   * those with time open or waiting on them, then the latest the app knows
   * (some logged: time on them is rework). `also`: issues the app keeps to put
   * first, if not there already.
   */
  pickable(also: readonly string[] = []): PickIssue[] {
    also = also.map(issueKey);
    const { issueTime, delegations } = this.deps.repos;
    const picks = new Map<string, Omit<PickIssue, 'loggedAt'>>();
    const add = (i: KnownIssue | undefined, roomId: string | null = null) => {
      if (!i) return;
      const issue = refOf(i);
      const had = picks.get(issue.id);
      if (had) had.roomId ??= roomId;
      else picks.set(issue.id, { issue, project: i.project, roomId });
    };
    const inFlight = delegations.issuesInFlight();
    const known = issueTime.issues([...also, ...inFlight.flatMap((f) => (f.issue ? [f.issue.id] : []))]);
    for (const id of also) add(known.get(id));
    for (const f of inFlight) {
      // Kept since its hand-out (about); its title, as Linear last told it, is the app's.
      if (f.issue)
        add(known.get(issueKey(f.issue.id)) ?? { ...f.issue, waitingSince: null, project: null }, f.roomId);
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
    const p = this.pickable([issueId]).find((x) => sameIssue(x.issue.id, issueId));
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
    issueId = issueKey(issueId);
    const a = this.openAway(awayId);
    const now = this.now();
    const p = this.pick(issueId);
    const open = this.deps.repos.issueTime.issue(issueId)
      ? this.deps.repos.issueTime.open(issueId).awaySpans
      : [];
    return this.offer(p, a, this.free(a, now), false, open).offer;
  }

  /**
   * "Working on <issue>": counts a time away on the issue, all it can
   * (`minutes` unset), or that many minutes from when the person left. On a
   * done issue, that's rework.
   */
  countAway(awayId: string, issueId: string, minutes?: number): void {
    issueId = issueKey(issueId);
    const { issueTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    const p = this.pick(issueId);
    const o = this.offer(p, a, this.free(a, now), false, []);
    if (o.offer.maxMs < AWAY_MIN_MS)
      throw new Error(`There's none of that time away left to count on ${issueId}.`);
    if (minutes !== undefined && !o.offer.minutes.includes(minutes)) {
      throw new Error(`${minutes} minutes can't be counted on ${issueId} from that time away.`);
    }
    this.keep(p);
    // Apart: what the issue's time takes is its claim (reworkDesk), what the UAT timer's gives back takes nothing.
    this.answering(a, () => {
      this.notTesting(a, now);
      this.rebill(
        a.startAt,
        () =>
          issueTime.addAwayTime(issueId, minutes === undefined ? o.can : firstOf(o.can, minutes * 60_000)),
        issueId,
      );
    });
    this.publish();
  }

  /** Takes off what was counted on the issue from a time away still asked about (unless it's been logged). */
  uncountAway(awayId: string, issueId: string): void {
    issueId = issueKey(issueId);
    const { issueTime, personTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const desk = personTime.deskIn(a.startAt, a.endAt).length > 0;
    // Apart, as countAway: only what the issue's time gave back is its claim's.
    this.answering(a, () => {
      this.rebill(a.startAt, () => issueTime.uncountAway(issueId, a.startAt, a.endAt), issueId);
      if (!desk && !issueTime.awayCountedIn(a.startAt, a.endAt)) this.unanswered(a, this.now());
    });
    this.publish();
  }

  /** "Away": the rest (if any) wasn't work, and it's not asked about again. */
  dismissAway(awayId: string): void {
    const a = this.openAway(awayId);
    const now = this.now();
    this.answering(a, () => this.notTesting(a, now));
    this.deps.repos.issueTime.answerAway(a.id, now);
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
   * time too, as saveUat will count it). UAT time in it they haven't said was
   * testing is free: any other answer takes it off (notTesting) as it counts.
   */
  private free(a: Pick<AwayRecord, 'startAt' | 'endAt' | 'uatAnsweredAt'>, now: number): Span[] {
    const { issueTime } = this.deps.repos;
    const [start, end] = [a.startAt, this.countEnd(a)];
    const unanswered = this.timing(a, now)?.issueId ?? null;
    const timer = issueTime.uatTimer();
    const uat =
      unanswered && timer && sameIssue(timer.issueId, unanswered) ? [] : this.timerSpans(timer, now);
    // With the app closed, it was nobody's (nor the timer's, which a crash stops where it was last seen).
    return subtract(
      [[start, end]],
      [...issueTime.personTimeIn(start, end, unanswered), ...uat, ...issueTime.closedIn(start, end)],
    );
  }

  /**
   * What the issue can count of a time away: all of `free` (what's left of it),
   * as agents' minutes then don't bill by themselves, and the steps shorter
   * than that. Time away counted joins nothing (see spans.ts), so each adds
   * exactly what it says. Reads only: the issue may not be kept yet (one from
   * Linear). `awaySpans`: its time away counted, not logged.
   */
  private offer(
    pick: PickIssue,
    a: Pick<AwayRecord, 'startAt' | 'endAt'>,
    free: readonly Span[],
    suggested: boolean,
    awaySpans: readonly Span[],
  ): { offer: AwayOffer; can: Span[] } {
    const can = [...free];
    const maxMs = lengthMs(can);
    const countedMs = lengthMs(awaySpans.filter(([s, e]) => s >= a.startAt && e <= a.endAt));
    return { offer: { ...pick, suggested, maxMs, minutes: steps(maxMs), countedMs }, can };
  }

  /**
   * Work on the issue was planned, queued or handed out. By the majordomo
   * (`byLead`), that's what it's replying to, unless it says otherwise.
   */
  about(issue: IssueRef, byLead = true): void {
    issue = refOf(issue);
    this.noLongerWaits(issue);
    if (byLead) {
      this.person.known(issue.id);
      this.leadOn(issue.id);
    }
    this.publish();
  }

  /** The majordomo says what the person's message is about (place_message). */
  saysAbout(a: MessageAbout): void {
    const { repos, agents } = this.deps;
    a = { ...a, issues: a.issues.map(refOf) };
    const targets: Target[] = [
      ...a.issues.map((i) => ({ issueId: i.id })),
      ...a.clients.map((client) => ({ client })),
      ...(a.threads ?? []).map((threadId) => ({ threadId })),
    ];
    if (!targets.length) throw new Error('Name the issues, threads or clients it is about.');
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
    issueId = issueKey(issueId);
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
    issue = refOf(issue);
    this.deps.repos.issueTime.upsertIssue(issue);
    this.deps.repos.issueTime.setWaiting(issue.id, this.now());
    this.leadNext.add(issue.id);
    this.publish();
  }

  /** Time the app couldn't see (or shouldn't have counted), added or taken off by hand. */
  adjust(issueId: string, minutes: number): void {
    issueId = issueKey(issueId);
    const { issueTime } = this.deps.repos;
    if (!issueTime.issue(issueId)) throw new Error(`No issue ${issueId}.`);
    const now = this.now();
    // What it would log (desk rework can take it below 0). Taking off more than
    // there is would hide time added later; below 0, there's none to take.
    const total = sumMs(this.clocks([issueId], now).get(issueId)!.days);
    const ms = minutes > 0 ? minutes * 60_000 : -Math.min(-minutes * 60_000, Math.max(0, total));
    if (ms === 0) return;
    issueTime.addManual(issueId, now, ms);
    this.publish();
  }

  /**
   * The issue is done: its open time becomes an entry, a line per calendar
   * month (monthLines). Returns what the majordomo should log, or says there's nothing.
   */
  async done(issueId: string, by: DoneBy): Promise<string> {
    issueId = issueKey(issueId);
    const { repos, agents } = this.deps;
    const issue = repos.issueTime.issue(issueId);
    if (!issue) throw new Error(`The app has no time for ${issueId}.`);
    // The person's: the Done button is their response to it, and what the majordomo is replying to
    // goes in with it, if that's about it.
    if (by === 'person') {
      this.active();
      this.person.respond([issueId], this.now());
      // Their click is their input: a Done held that it says their time up to logs first, with what
      // respond put on the issue from before it.
      this.logHeld();
    }
    // Once logged, time spent waiting on a server can't come off any more: last chance to find one.
    this.save();
    const before = repos.issueTime.lastCompletedAt(issueId);
    await Promise.all(repos.issueTime.waitedOn(issueId).map((id) => agents.checkServing(id)));
    const logged = `${issueId} has no time open (it was already logged when it was done, or none was kept), so there's nothing to log.`;
    // Done by the other (the person's button, or the majordomo) while this looked: what's open since is rework.
    if (repos.issueTime.lastCompletedAt(issueId) !== before) return logged;
    const now = this.now();
    // Their button: they were here up to its logging too, past the servers' check (else that wait,
    // found on the issue at their next input, would open it again as rework).
    if (by === 'person') this.active(now);
    this.person.closing(issueId, by === 'majordomo');
    // Its UAT timer's time goes in, and it stops: testing it is over.
    if (sameIssue(repos.issueTime.uatTimer()?.issueId, issueId)) this.endUat(now);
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
    // A Done of the issue still held (the majordomo's, waiting on a time away's answer, say) takes what's before it.
    const open = repos.issueTime.open(issueId, true);
    const held = this.unconfirmedUat(issueId, now);
    const clock = this.clocks([issueId], now, held, true).get(issueId)!;
    // No time open and not in flight (say, the Done button, then the majordomo closing it in
    // Linear): nothing to record. In flight, it's recorded even with no time: the entry is
    // what ends its time in flight in its room.
    if (
      !open.spans.length &&
      !open.exactSpans.length &&
      !open.adjustMs &&
      // Desk rework that nets to nothing in each month leaves no line (as openIssues has it).
      !monthLines(open.deskDays, now).length &&
      !repos.delegations.issuesInFlight().some((f) => sameIssue(f.issue?.id, issueId))
    ) {
      return logged;
    }
    // The majordomo's waits for their next input to say what their time since their last was (logHeld),
    // and one after a Done still held waits for that one, to log after it.
    const waits = by === 'majordomo' || repos.issueTime.heldEntries().some((e) => e.issueId === issueId);
    // At once: a crash between the two would leave the person's held, to log as the majordomo's.
    const entry = repos.db.transaction(() => {
      const made = repos.issueTime.complete(issueId, now, [], held, clock.runDesk, true);
      return repos.issueTime.setLines(made.id, this.linesOf(made), !waits);
    })();
    repos.issueTime.setWaiting(issueId, null);
    this.deps.onDone?.(refOf(issue));
    // A worker that keeps going is reworking it. (The majordomo, logging it, isn't.)
    for (const agentId of still) this.startOn(agentId, issueId, now);
    this.publish();
    if (waits)
      return `${issueId} is done. The app logs its time once the person's input says what their time up to now was: it sends you what to log then. Don't log it now.`;
    const text = this.logText(issue, entry, by);
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo to log it.');
    this.send(lead.id, entry.id, text, (at) => repos.issueTime.markSent(entry.id, at));
    return text;
  }

  /**
   * Logs each Done held (done) once the person's input since has said what
   * their time up to it was: hands-on or desk time (PersonTime.input, which
   * puts what was on it on it), or a time away, once they answer it (any
   * answer: notTesting or keepUat), and the majordomo's word on what any
   * message of theirs from before it was about. What that put on it up to its Done goes
   * in (fold), with what its runs bill now that it's known (bill), so it's
   * logged once, with all its time, and no rework from that time.
   */
  private logHeld(send = true): void {
    const { repos, agents } = this.deps;
    const { issueTime } = repos;
    const seen = issueTime.lastSeen();
    const lead = agents.lead();
    const now = this.now();
    // An issue's log in order: a later one's lines take off the ones before it (takeOffs), and it has the desk rework (assign).
    const waiting = new Set<string>();
    for (const held of issueTime.heldEntries()) {
      const asked = issueTime
        .openAways()
        .some((a) => a.uatAnsweredAt === null && a.startAt < held.completedAt && a.endAt > held.completedAt);
      // Time before the Done that a message of theirs took may be the issue's: known once the majordomo says.
      if (
        waiting.has(held.issueId) ||
        seen === null ||
        seen < held.completedAt ||
        asked ||
        repos.personTime.awaitsPlacing(held.completedAt)
      ) {
        waiting.add(held.issueId);
        continue;
      }
      const issue = issueTime.issue(held.issueId);
      if (!issue) continue;
      repos.db.transaction(() => {
        this.bill(held.completedAt);
        issueTime.fold(held.id, this.unconfirmedUat(held.issueId, now));
      })();
      const entry = issueTime.setLines(held.id, this.linesOf(held), true);
      // Null: a held Done may be the person's, held behind the majordomo's (done), and the majordomo
      // has to know to set it completed in Linear.
      const text = this.logText(issue, entry, null);
      // With no majordomo, or on a start, resendUnsent hands it over once there is one.
      if (lead && send) this.send(lead.id, entry.id, text, (at) => issueTime.markSent(entry.id, at));
    }
  }

  /** The entry's lines (a line per calendar month, monthLines), from its time. */
  private linesOf(entry: IssueEntry): DayTime[] {
    const { time, runDesk } = this.deps.repos.issueTime.entryTime(entry.id);
    const desk = new Map(runDesk);
    for (const [date, ms] of time.deskDays) desk.set(date, (desk.get(date) ?? 0) + ms);
    return takeOffs(
      monthLines(dayMs(time.exactSpans, desk, time.adjustMs, entry.completedAt), entry.completedAt),
      this.earlier(entry).flatMap((e) => e.days),
    );
  }

  /**
   * What the majordomo logs for the entry (logText). A Done of the issue still
   * held after it takes its desk rework (assign), so what it has left may go there.
   */
  private logText(issue: IssueRef, entry: IssueEntry, by: DoneBy | null): string {
    const next = this.deps.repos.issueTime
      .heldEntries()
      .some((e) => e.issueId === entry.issueId && e.id !== entry.id);
    return logText(issue, entry, by, this.earlier(entry), next);
  }

  /** The issue's entries before this one. */
  private earlier(entry: IssueEntry): IssueEntry[] {
    const all = this.deps.repos.issueTime.entriesOf(entry.issueId);
    return all.slice(
      0,
      Math.max(
        0,
        all.findIndex((e) => e.id === entry.id),
      ),
    );
  }

  /**
   * The UAT timer's time on the issue the person hasn't said was testing: in a
   * time away still asked about (timing), or since their last input, which
   * their next says (a time away to ask about, or they were here). It isn't
   * logged until then.
   */
  private unconfirmedUat(issueId: string, now: number): Span[] {
    const { issueTime } = this.deps.repos;
    const asked = issueTime.openAways().flatMap((a) => {
      const t = this.timing(a, now);
      return t && sameIssue(t.issueId, issueId) ? t.spans : [];
    });
    const seen = issueTime.lastSeen();
    const since = seen !== null && seen < now ? intersect(issueTime.uatOf(issueId, seen), [[seen, now]]) : [];
    return union([...asked, ...(lengthMs(since) >= AWAY_MIN_MS ? since : [])]);
  }

  /** Entries the majordomo never got (the app quit, or sending failed): hand them over now. */
  resendUnsent(): void {
    const { issueTime, personTime } = this.deps.repos;
    const lead = this.deps.agents.lead();
    if (!lead) return;
    for (const entry of issueTime.unsent()) {
      const issue = issueTime.issue(entry.issueId);
      if (!issue) continue;
      this.send(lead.id, entry.id, this.logText(issue, entry, null), (at) =>
        issueTime.markSent(entry.id, at),
      );
    }
    for (const entry of personTime.entries()) if (entry.sentAt === null) this.sendBusiness(lead.id, entry);
  }

  /**
   * Once a day, as the person starts it: the Business Operations time from
   * before today goes to the majordomo to log, with the messages of theirs
   * from before today that are still unplaced, in case it can tell. It's asked
   * about each once, however late its reply to it ended. First, time on
   * threads from before today that got no issue is settled (settleThreads):
   * that needs no majordomo.
   */
  private handOver(now: number): void {
    const { personTime } = this.deps.repos;
    const today = midnight(now);
    const lead = this.deps.agents.lead();
    if (this.handedOver === today) return;
    personTime.settleThreads(today);
    if (!lead) return;
    this.handedOver = today;
    const last = personTime.entries(1)[0];
    if (last && last.createdAt >= today) return;
    const month = startOfMonth(now);
    const cuts: Array<{ client: string | null; before: number }> = [];
    const days = personTime.business().flatMap(({ client, spans }) => {
      // Under BUSINESS_MIN_MS waits for more, until its month is over.
      const before = lengthMs(spans.filter(([, e]) => e <= today)) >= BUSINESS_MIN_MS ? today : month;
      const handed = spans.filter(([, e]) => e <= before);
      if (!handed.length) return [];
      cuts.push({ client, before });
      // One line per month, on its last day worked (0: no month is the "done" one).
      return monthLines(dayMs(handed, undefined, 0, now), 0).map((d) => ({ client, ...d }));
    });
    const asks = this.unplaced(null).flatMap((u) => (u.at < today ? [u.messageId] : []));
    if (days.length || asks.length) this.sendBusiness(lead.id, personTime.handOver(now, cuts, days, asks));
  }

  private sendBusiness(leadId: string, entry: BusinessEntry): void {
    const { personTime } = this.deps.repos;
    const earlier = personTime.entries().filter((e) => e.createdAt < entry.createdAt);
    const text = businessText(entry, this.unplaced(entry.id), earlier);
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
    this.unrebill?.();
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
    issueId = issueKey(issueId);
    const w = this.working.get(agentId);
    const since = w?.on.get(issueId);
    // Saved this very moment: there's nothing to add.
    if (!w || since === undefined || since === now) return;
    this.deps.repos.issueTime.addAgentTime(issueId, since, now, w.waits ? agentId : null);
  }

  /** The agent counts on the issue from now: it opens a done one again (rework), and shows it ticking. */
  private startOn(agentId: string, issueId: string, now: number): void {
    issueId = issueKey(issueId);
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
    return issueKey(d.issue.id);
  }

  /** The UAT timer's time not saved yet, as `saveUat` will count it. */
  private timerSpans(t: UatTimer | null, now: number): Span[] {
    if (!t) return [];
    const end = uatEnd(t, now);
    // Still running (not cut off by sleep or the cap): live even just after a save, so the time keeps growing.
    return end === now || end > t.lastSeenAt ? [[t.lastSeenAt, end]] : [];
  }

  private publish(): void {
    // Every input, and every answer to a time away, publishes: a Done held for one logs here.
    this.logHeld();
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

/** Of AWAY_STEPS, those that leave at least AWAY_MIN_MS of `ms`: else it's "all of it" under another label. */
const steps = (ms: number) => AWAY_STEPS.filter((m) => m * 60_000 + AWAY_MIN_MS <= ms);

/** An open issue's time as it stands (TimeKeeper.clocks). */
interface IssueClock {
  /** Per local day, in ms, with hand adjustments. */
  days: Map<string, number>;
  /** The desk time its open runs bill, per local day: what logging them bills (billedDesk). */
  runDesk: Map<string, number>;
  handsOnMs: number;
  deskMs: number;
  /** What of each ms from now its desk time grows by: deskRateAt now / the issues agents run on now. */
  share: number;
  /** An agent works on it now (billing or not). */
  running: boolean;
  /** The UAT timer runs on it. */
  timing: boolean;
  uatMs: number;
  awayMs: number;
  adjustMs: number;
}

/** Where what can count of a time away ends: when the person came back, or AWAY_MAX_MS after they left. */
/** Enough of the person's message to tell which it is. */
function quoteOf(m: ChatMessage): string {
  const text = messageText(m).trim();
  return text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX)}…` : text;
}

/**
 * What the majordomo logs for an entry: a line per month. Rework in a month an
 * earlier entry of the issue already has a Harvest entry for goes onto that
 * one, unless it's been invoiced; else it's a new entry. `next`: a later Done
 * of the issue is still held, so what this one has none of may log with it.
 */
function logText(
  issue: IssueRef,
  entry: IssueEntry,
  by: DoneBy | null,
  earlier: readonly IssueEntry[] = [],
  next = false,
): string {
  const closed = `which has closed its time: don't call issue_done for it. Set it to its team's completed status in Linear if it isn't already.`;
  // Null: whose Done it was isn't known (sent again after a restart, or held: logHeld).
  const head =
    by === 'person'
      ? `The person marked ${issue.id} "${issue.title}" done in the app, ${closed}`
      : by === 'majordomo'
        ? `${issue.id} is done.`
        : `${issue.id} "${issue.title}" was marked done in the app, ${closed}`;
  if (!entry.days.length)
    return next
      ? `${head} Its time logs with its next Done, still held: the app sends you what to log for that one once it logs, so there's nothing to log for this one.`
      : `${head} No time was kept for it, so there's nothing to log.`;
  const note = `Each entry's notes: the issue's title, then its URL on the next line.`;
  const what = `${issue.id} "${issue.title}" (${issue.url})`;
  const had = earlier.flatMap((e) => e.days);
  // Not a line on Harvest already (the December correction, migration 034), nor one kept there (takeOffs).
  const lines = entry.days.flatMap((d, i) =>
    d.harvestId || d.invoiced ? [] : [logLine(i + 1, what, d, had)],
  );
  if (!lines.length) return `${head} Its time is on Harvest already, so there's nothing to log.`;
  return [
    `${head} Log its time to Harvest now, as your instructions say. ${note}`,
    ...lines,
    loggedText(entry.id),
  ].join('\n');
}

/**
 * The lines of an entry, with each that takes time off (reworkDesk) split over
 * the Harvest entries the month's earlier lines (`had`) went on, newest first,
 * each taking off no more than the app put on it: Harvest can't go below 0.
 * Not one with a take-off reported invoiced: that time stays on it. A line not
 * reported back yet went where logLine sent it: onto the entry before it, or
 * the month's entry found by its notes (NOTES). What's more than they have
 * isn't on Harvest, so it stays on as if invoiced (IssueTimeRepo.complete).
 */
export function takeOffs(lines: readonly DayTime[], had: readonly DayTime[]): DayTime[] {
  const cents = (h: number) => Math.round(h * 100);
  return lines.flatMap((d) => {
    if (d.hours >= 0) return [d];
    const month = d.date.slice(0, 7);
    const ofMonth = had.filter((x) => x.date.slice(0, 7) === month);
    const has = new Map<string, number>();
    const invoiced = new Set<string>();
    ofMonth.forEach((x, i) => {
      const id =
        x.harvestId ??
        (x.invoiced ? undefined : x.hours < 0 ? (x.onto ?? NOTES) : sentTo(ofMonth.slice(0, i)));
      if (id === undefined) return;
      if (x.invoiced) invoiced.add(id);
      // Delete first: the map's order is then newest last.
      const was = has.get(id) ?? 0;
      has.delete(id);
      has.set(id, was + (x.invoiced ? 0 : cents(x.hours)));
    });
    let need = -cents(d.hours);
    const out: DayTime[] = [];
    for (const [id, ms] of [...has].reverse()) {
      const take = Math.min(need, invoiced.has(id) ? 0 : ms);
      if (take <= 0) continue;
      out.push({ date: d.date, hours: -take / 100, ...(id === NOTES ? {} : { onto: id }) });
      need -= take;
    }
    if (need > 0) out.push({ date: d.date, hours: -need / 100, invoiced: true });
    return out;
  });
}

/** The month's Harvest entry the app knows only by its notes: lines went on it before it was reported back. */
const NOTES = '';

/**
 * Where logLine sent a line putting time on, with `before` the month's lines
 * before it: onto the latest's entry, the one found by its notes if that
 * isn't known yet, or (none to go onto) a new one, which is that one too.
 */
function sentTo(before: readonly DayTime[]): string {
  const onto = before.findLast((x) => !x.invoiced && (x.harvestId || x.hours > 0));
  return onto?.harvestId ?? NOTES;
}

/**
 * A line to log: onto the Harvest entry the latest earlier line of its month
 * went on (in `had`), unless that's been invoiced; else a new entry. Latest:
 * when one was invoiced, later lines went on a new one. If that line isn't
 * known to be on Harvest yet (its entry was never reported back), it may be
 * there all the same, so the majordomo looks for it by its notes before
 * making a second entry for the month. A line below 0 takes time off the
 * entry takeOffs gave it: if it's been invoiced, the time stays there, and
 * the majordomo reports it (harvest_logged).
 */
function logLine(n: number, what: string, d: DayTime, had: readonly DayTime[]): string {
  const month = d.date.slice(0, 7);
  // A line taking time off with no Harvest entry made none, so it isn't one to go onto.
  const onto = had.findLast(
    (x) => x.date.slice(0, 7) === month && !x.invoiced && (x.harvestId || x.hours > 0),
  );
  if (d.hours < 0) {
    const entry = d.onto
      ? `Harvest entry ${d.onto}`
      : `its Harvest entry for ${month} (find it by its notes)`;
    return `${n}. ${what}: take ${-d.hours} h off ${entry}, if it isn't invoiced (is_invoiced in Harvest); if it is, leave it as it is and report this line as invoiced.`;
  }
  if (!onto) return `${n}. ${what}: a new entry of ${d.hours} h on ${d.date}.`;
  const entry = onto.harvestId
    ? `Harvest entry ${onto.harvestId}`
    : `its Harvest entry for ${month} (find it by its notes)`;
  return `${n}. ${what}: update ${entry} by +${d.hours} h, if it isn't invoiced (is_invoiced in Harvest); if it is${onto.harvestId ? '' : ", or there's none"}, a new entry of ${d.hours} h on ${d.date}.`;
}

const loggedText = (entryId: string) =>
  `Then call harvest_logged with entry ${entryId} and, for each line by its number, the ID of the Harvest entry it went on (for a line taking time off, the one it came off, or with invoiced: true the one you left as it was).`;

/** Null: there's nothing to log or ask about. */
function businessText(
  entry: BusinessEntry,
  unplaced: OwnTime['unplaced'],
  earlier: readonly BusinessEntry[],
): string | null {
  const parts = [];
  if (entry.days.length) {
    const had = earlier.flatMap((e) => e.days);
    parts.push(
      [
        'The person’s Business Operations time in the app (on no issue), by client. Log it to Harvest now, as your instructions say:',
        ...entry.days.map((d, i) =>
          logLine(
            i + 1,
            d.client ?? 'No client (their own)',
            d,
            had.filter((x) => x.client === d.client),
          ),
        ),
        loggedText(entry.id),
      ].join('\n'),
    );
  }
  if (unplaced.length) {
    parts.push(
      [
        "The app doesn't know what these messages of the person's were about, so their time is on nothing yet. Where you can tell, place each with place_message, giving the message's id as message; leave the others, as the person can place them on the Time page:",
        ...unplaced.map((u) => `- message ${u.messageId} (${dayOf(u.at)}): "${u.text}"`),
      ].join('\n'),
    );
  }
  return parts.length ? parts.join('\n\n') : null;
}
