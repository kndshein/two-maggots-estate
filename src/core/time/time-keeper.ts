// Keeps the time per Linear issue, for Harvest (the person's rules):
// - An agent counts while it works on the issue, and a worker while it waits
//   on work it runs in the background, until that ends (not while it waits on
//   a permission prompt, is queued or idle). The majordomo's replies count only
//   for the issues they're about: its report on the issue, or a message it
//   says is about it (about_issue, plan, delegate, issue_done).
// - The person counts while active in the app with the issue's chat open: an
//   agent's on the issue, or the majordomo's while the issue waits on them
//   (from when the majordomo is told about it to their next message about it).
//   Their messages about the issue count too, from when they wrote them (a
//   message that waited in the majordomo's queue counts from then), and so does
//   their answer to a decision about it from Needs-you.
// - The person's UAT timer counts while it runs (one at a time, on one issue),
//   for testing done outside the app. It has no idle cutoff, but stops itself
//   after UAT_MAX_MS, and on sleep, a hang or a crash counts only up to the last
//   moment the app knew it was running (uatEnd).
// - Gaps of over ten minutes without either don't count (see spans.ts). When
//   the person comes back to the app after such a gap, the app asks whether to
//   count their time away (at most AWAY_MAX_MS of it, from when they left), and
//   on which issues. What they count is activity (source 'away'), split by day
//   and logged like the rest, but it counts as exactly what they said: it joins
//   nothing across a gap. The same minutes away can't be counted on two issues.
// - When the issue is done, its time goes to the majordomo to log, one Harvest
//   entry per day. Work after that is rework: a new entry of its own.

import type { Repos } from '../db';
import { APP_SENDER, type AgentManager } from '../agents/agent-manager';
import type { EventHub } from '../events/event-hub';
import type { AgentStatus } from '../../shared/agent-events';
import {
  AWAY_MAX_MS,
  AWAY_MIN_MS,
  AWAY_STEPS,
  SAVE_EVERY_MS,
  uatEnd,
  type AwayOffer,
  type IssueEntry,
  type IssueRef,
  type IssueTime,
  type TimeAway,
  type TimeHistory,
  type UatRun,
} from '../../shared/models';
import type { AwayRecord } from '../db';
import {
  IDLE_MS,
  JOIN_MS,
  byDay,
  dayOf,
  firstOf,
  lengthMs,
  stretches,
  subtract,
  totalMs,
  type Span,
} from './spans';

/** Statuses in which an agent is working: not starting a session, nor waiting on a permission prompt. */
const WORKING = new Set<AgentStatus>(['thinking', 'reading', 'editing', 'running_command']);

/** Who logs it: from the person's Done button the majordomo is told; its own call gets the answer back. */
export type DoneBy = 'person' | 'majordomo';

export class TimeKeeper {
  private viewing: { agentId: string | null; focused: boolean } = { agentId: null, focused: false };
  /** Agents working right now: on which issues, each since when. */
  private working = new Map<string, Map<string, number>>();
  /** The issues the majordomo's current reply is about, through any pauses for permission. */
  private leadTurn = new Set<string>();
  /** Issues it's been sent a report on: its next reply is about them. */
  private leadNext = new Set<string>();
  private leadInTurn = false;
  private unsubscribe: () => void;
  private saver: ReturnType<typeof setInterval>;

  constructor(
    private readonly deps: {
      repos: Repos;
      agents: AgentManager;
      hub: EventHub;
      /** An issue was marked done. */
      onDone?: (issue: IssueRef) => void;
      now?: () => number;
    },
  ) {
    this.unsubscribe = deps.hub.subscribe((e) => {
      if (e.type === 'agent-event' && e.event.kind === 'status') this.status(e.agentId, e.event.status);
      // The person wrote to an agent: about that agent's issue. To the majordomo,
      // the majordomo says which issue it's about (about_issue), unless it answers
      // a decision about one from Needs-you.
      if (e.type === 'message' && e.message.body.type === 'user' && !e.message.body.from) {
        const agent = deps.agents.get(e.message.agentId);
        const { answering, queuedAt } = e.message.body;
        if (agent && agent.role !== 'lead') this.activity(this.issueOf(agent.id), this.now());
        else if (agent && answering) this.answered(answering, queuedAt ?? e.message.createdAt);
      }
    });
    deps.agents.onTurnEnd((agentId) => {
      if (deps.agents.get(agentId)?.role !== 'lead') return;
      this.leadInTurn = false;
      this.leadTurn.clear();
    });
    // A timer left from a crash: its time is saved up to when it was last seen running.
    const left = deps.repos.issueTime.uatTimer();
    if (left) deps.repos.issueTime.stopUat(left.lastSeenAt);
    this.saver = setInterval(() => this.save(), SAVE_EVERY_MS);
    this.saver.unref?.();
  }

  /** Saves agents' work so far; each picks up from now (the spans join up again). */
  save(): void {
    const now = this.now();
    for (const w of this.working.values()) {
      for (const [id, since] of w) {
        this.deps.repos.issueTime.addActivity(id, since, now, 'agent');
        w.set(id, now);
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
          issue: { id: issue.id, title: issue.title, url: issue.url },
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
    this.endUat(now);
    issueTime.startUat(issue.id, now);
    this.publish();
  }

  /**
   * Starts the UAT timer on what a Needs-you card is about: its decision's
   * issue, else its agent's latest task's. Null if that's none.
   */
  startUatFor(needsYouId: string): IssueRef | null {
    const { repos } = this.deps;
    const item = repos.needsYou.get(needsYouId);
    if (!item) throw new Error(`No Needs-you item ${needsYouId}.`);
    const issue =
      (item.kind === 'decision' ? item.issue : undefined) ??
      repos.delegations.list({ workerAgentId: item.agentId })[0]?.issue ??
      null;
    if (issue) this.startUat(issue);
    return issue;
  }

  /** Starts the UAT timer on an issue the app knows. */
  startUatOn(issueId: string): IssueRef {
    const issue = this.deps.repos.issueTime.issue(issueId);
    if (!issue) throw new Error(`No issue ${issueId}.`);
    const ref = { id: issue.id, title: issue.title, url: issue.url };
    this.startUat(ref);
    return ref;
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
    const now = this.now();
    return this.deps.repos.issueTime.openIssues().map((issue) => {
      const open = this.deps.repos.issueTime.open(issue.id);
      const agents = this.agentSpans(issue.id, now);
      const uat = this.liveUat(issue.id, now);
      const live = [...agents, ...uat];
      return {
        issue: { id: issue.id, title: issue.title, url: issue.url },
        trackedMs: totalMs([...open.spans, ...live], open.awaySpans),
        uatMs: totalMs([...open.uatSpans, ...uat]),
        awayMs: totalMs([], open.awaySpans),
        adjustMs: open.adjustMs,
        asOf: now,
        growing: live.length > 0,
        working: agents.length > 0,
        waiting: issue.waitingSince !== null,
      };
    });
  }

  /** Today so far (open time and entries logged), and every entry, newest first. */
  history(): TimeHistory {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    const date = dayOf(now);
    let hours = 0;
    for (const issue of issueTime.openIssues()) {
      const open = issueTime.open(issue.id);
      const days = byDay(
        [...open.spans, ...this.liveSpans(issue.id, now)],
        open.adjustMs,
        now,
        open.awaySpans,
      );
      hours += days.find((d) => d.date === date)?.hours ?? 0;
    }
    const entries = issueTime.entries().flatMap((e) => {
      const issue = issueTime.issue(e.issueId);
      return issue ? [{ ...e, issue: { id: issue.id, title: issue.title, url: issue.url } }] : [];
    });
    for (const e of entries) hours += e.days.find((d) => d.date === date)?.hours ?? 0;
    return { today: { date, hours: Math.round(hours * 100) / 100 }, entries };
  }

  setViewing(agentId: string | null, focused: boolean): void {
    const changed = agentId !== this.viewing.agentId || focused !== this.viewing.focused;
    this.viewing = { agentId, focused };
    // Opening a chat is using the window. Not presence, though: the app changes the view by
    // itself too (an archived agent's chat falls back to the majordomo's), and the person
    // coming back always moves the mouse or types, which personActive hears.
    if (changed && focused && this.onViewedIssues(this.now())) this.publish();
  }

  /** The person used the window (the window sends this at most every so often while they do). */
  personActive(): void {
    if (!this.viewing.focused) return;
    const now = this.now();
    const away = this.present(now);
    if (this.onViewedIssues(now) || away) this.publish();
  }

  /** Counts a moment of the person on the issues of the chat they have open. Says whether there were any. */
  private onViewedIssues(now: number): boolean {
    const { agentId } = this.viewing;
    const agent = agentId ? this.deps.agents.get(agentId) : undefined;
    if (!agent) return false;
    // Only issues still open: looking back at a done issue's chat isn't rework.
    const open = new Set(this.deps.repos.issueTime.openIssues().map((i) => i.id));
    const issues = agent.role === 'lead' ? this.waitingIssues() : [this.issueOf(agent.id)];
    let any = false;
    for (const id of issues) {
      if (!id || !open.has(id)) continue;
      this.deps.repos.issueTime.addActivity(id, now, now, 'person');
      any = true;
    }
    return any;
  }

  /**
   * The person is using the app, in any view: back after over IDLE_MS away,
   * with some of it left that an issue can count, that's a time away to ask
   * about. Says whether it was.
   */
  private present(now: number): boolean {
    const { issueTime } = this.deps.repos;
    const last = issueTime.seen(now);
    if (last === null || now - last <= IDLE_MS) return false;
    // Away testing with the UAT timer, say, it's counted already.
    if (this.assess({ startAt: last, endAt: now }, now).leftMs < AWAY_MIN_MS) return false;
    issueTime.addAway(last, now);
    return true;
  }

  /**
   * Time away still asked about, oldest first, and what each issue can count of
   * it. One the person counted, with nothing left to count or undo, is answered
   * here, so it can't come back later unasked (say, all of it counted, then
   * logged). One they never counted any of isn't shown while no issue can take
   * it, but stays open, as an issue may yet open that can.
   */
  aways(): TimeAway[] {
    const { issueTime } = this.deps.repos;
    const now = this.now();
    return issueTime.openAways().flatMap((a) => {
      const { leftMs, offers } = this.assess(a, now);
      // Nothing left to count. Time counted and not logged keeps it shown (falls through), so
      // the person can still undo until they say they're done with it.
      if (leftMs < AWAY_MIN_MS && !offers.some((o) => o.countedMs > 0)) {
        if (issueTime.awayCountedIn(a.startAt, a.endAt)) issueTime.answerAway(a.id, now);
        return [];
      }
      return [{ id: a.id, startAt: a.startAt, endAt: a.endAt, countEndAt: countEnd(a), leftMs, offers }];
    });
  }

  /**
   * What a time away (stored or not yet) can count on each issue the person
   * may pick, and what's left to count: the most any of them can take, as an
   * agent may have counted some of it on one issue but not another.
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
    const open = issueTime.openIssues().map((i) => i.id);
    const ids = [...suggested, ...open.filter((id) => !suggested.includes(id))];
    const offers = ids.flatMap((id) => {
      const o = this.offer(id, a, free, suggested.includes(id), now);
      return o ? [o.offer] : [];
    });
    return { leftMs: Math.max(0, ...offers.map((o) => o.maxMs)), offers };
  }

  /**
   * Counts a time away on the issue: all it can (`minutes` unset), or that many
   * minutes from when the person left. On a done issue, that's rework.
   */
  countAway(awayId: string, issueId: string, minutes?: number): void {
    const { issueTime } = this.deps.repos;
    const a = this.openAway(awayId);
    const now = this.now();
    const o = this.offer(issueId, a, this.free(a, now), false, now);
    if (!o || o.offer.maxMs < AWAY_MIN_MS)
      throw new Error(`There's none of that time away left to count on ${issueId}.`);
    if (minutes !== undefined && !o.offer.minutes.includes(minutes)) {
      throw new Error(`${minutes} minutes can't be counted on ${issueId} from that time away.`);
    }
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
    const t = this.deps.repos.issueTime.uatTimer();
    const uat = t ? this.liveUat(t.issueId, now) : [];
    return subtract([[start, end]], [...this.deps.repos.issueTime.personTimeIn(start, end), ...uat]);
  }

  /**
   * What the issue can count of a time away (`free`, what's left of it): all
   * but what the issue counts anyway (an agent on it, logged or not), and the
   * steps shorter than that. Time away counted joins nothing (see spans.ts),
   * so each adds exactly what it says.
   */
  private offer(
    issueId: string,
    a: Pick<AwayRecord, 'startAt' | 'endAt'>,
    free: readonly Span[],
    suggested: boolean,
    now: number,
  ): { offer: AwayOffer; can: Span[] } | null {
    const { issueTime } = this.deps.repos;
    const issue = issueTime.issue(issueId);
    if (!issue) return null;
    const live = this.liveSpans(issueId, now);
    const all = issueTime.allActivity(issueId);
    const counts = stretches([...all.spans, ...live], all.awaySpans);
    const can = subtract(free, counts);
    const maxMs = lengthMs(can);
    const open = issueTime.open(issueId);
    const countedMs = lengthMs(open.awaySpans.filter(([s, e]) => s >= a.startAt && e <= a.endAt));
    if (maxMs < AWAY_MIN_MS && !countedMs) return null;
    // A step leaves at least AWAY_MIN_MS, else it's "Count all" again under another label.
    const minutes = AWAY_STEPS.filter((m) => m * 60_000 + AWAY_MIN_MS <= maxMs);
    return {
      offer: {
        issue: { id: issue.id, title: issue.title, url: issue.url },
        suggested,
        maxMs,
        minutes,
        countedMs,
      },
      can,
    };
  }

  /**
   * The person's latest message to the majordomo (or the one they wrote at
   * `at`, which decided a decision about it) is about this issue (it says so
   * with about_issue, or by planning, delegating or closing a decision for
   * it): it counts, and the issue no longer waits on them.
   */
  about(issue: IssueRef, at?: number): void {
    const { repos, agents } = this.deps;
    repos.issueTime.upsertIssue(issue);
    repos.issueTime.setWaiting(issue.id, null);
    const lead = agents.lead();
    const wrote = at ?? (lead ? lastPersonMessageAt(repos, lead.id) : undefined);
    // A message from before the issue was last done is about that entry, not new work.
    const done = repos.issueTime.lastCompletedAt(issue.id);
    if (wrote === undefined || done === null || wrote > done) {
      this.activity(issue.id, wrote ?? this.now(), { publish: false });
    }
    // The majordomo's reply is about it from here.
    this.leadTurn.add(issue.id);
    const leadWork = lead && this.working.get(lead.id);
    if (leadWork && !leadWork.has(issue.id)) leadWork.set(issue.id, this.now());
    this.publish();
  }

  /**
   * The person's answer (written at `at`) to a decision from Needs-you reached
   * the majordomo: if the decision is about an issue, it counts like their
   * message about it (about), and the reply it starts is about it.
   */
  private answered(decisionId: string, at: number): void {
    const { repos } = this.deps;
    const d = repos.needsYou.get(decisionId);
    const issue = d?.kind === 'decision' ? d.issue : undefined;
    if (!issue) return;
    repos.issueTime.upsertIssue(issue);
    repos.issueTime.setWaiting(issue.id, null);
    const done = repos.issueTime.lastCompletedAt(issue.id);
    if (done === null || at > done) this.activity(issue.id, at, { publish: false });
    this.leadNext.add(issue.id);
    this.publish();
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
    const total = totalMs([...open.spans, ...this.liveSpans(issueId, now)], open.awaySpans) + open.adjustMs;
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
    const now = this.now();
    // Its UAT timer's time goes in, and it stops: testing it is over.
    if (repos.issueTime.uatTimer()?.issueId === issueId) this.endUat(now);
    // Agents still on it: their time so far goes in.
    const still: string[] = [];
    for (const [agentId, w] of this.working) {
      const since = w.get(issueId);
      if (since === undefined) continue;
      repos.issueTime.addActivity(issueId, since, now, 'agent');
      w.delete(issueId);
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
      !open.awaySpans.length &&
      !open.adjustMs &&
      !repos.delegations.issuesInFlight().some((f) => f.issue?.id === issueId)
    ) {
      return `${issueId} has no time open (it was already logged when it was done, or none was kept), so there's nothing to log.`;
    }
    const days = byDay(open.spans, open.adjustMs, now, open.awaySpans);
    const entry = repos.issueTime.complete(issueId, now, days);
    repos.issueTime.setWaiting(issueId, null);
    this.deps.onDone?.({ id: issue.id, title: issue.title, url: issue.url });
    // A worker that keeps going is reworking it. (The majordomo, logging it, isn't.)
    for (const agentId of still) {
      this.working.get(agentId)?.set(issueId, now);
      repos.issueTime.addActivity(issueId, now, now, 'agent');
    }
    this.publish();
    const text = logText(issue, entry, by);
    if (by === 'majordomo') {
      repos.issueTime.markSent(entry.id, now);
      return text;
    }
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo to log it.');
    // Not awaited: it waits while the majordomo is mid-reply, and the button shouldn't.
    // If it never gets there, it's sent again on the next start.
    void this.send(lead.id, entry, text).catch(() => undefined);
    return text;
  }

  /** Entries the majordomo never got (the app quit, or sending failed): hand them over now. */
  resendUnsent(): void {
    const lead = this.deps.agents.lead();
    if (!lead) return;
    for (const entry of this.deps.repos.issueTime.unsent()) {
      const issue = this.deps.repos.issueTime.issue(entry.issueId);
      if (issue) void this.send(lead.id, entry, logText(issue, entry, 'person')).catch(() => undefined);
    }
  }

  /** Agents' work so far counts (the app is closing). */
  close(): void {
    clearInterval(this.saver);
    this.save();
    this.endUat(this.now());
    this.working.clear();
    this.unsubscribe();
  }

  private async send(leadId: string, entry: IssueEntry, text: string): Promise<void> {
    await this.deps.agents.send(leadId, text, { from: APP_SENDER });
    this.deps.repos.issueTime.markSent(entry.id, this.now());
  }

  private status(agentId: string, status: AgentStatus): void {
    const now = this.now();
    const was = this.working.get(agentId);
    const agent = this.deps.agents.get(agentId);
    // Not the majordomo's: its time is per reply, for the issues that reply is about. Counted past the
    // reply's end, those would keep counting while it moved on to others.
    const counts =
      WORKING.has(status) ||
      (status === 'waiting_background' && agent !== undefined && agent.role !== 'lead');
    if (counts) {
      if (was) return;
      if (!agent) return;
      if (agent.role === 'lead' && !this.leadInTurn) {
        // A new reply: about the reports it's been sent since its last one.
        this.leadInTurn = true;
        this.leadTurn = new Set(this.leadNext);
        this.leadNext.clear();
      }
      const issues = agent.role === 'lead' ? [...this.leadTurn] : [this.issueOf(agentId)];
      const on = new Map(issues.filter((i): i is string => Boolean(i)).map((i) => [i, now]));
      this.working.set(agentId, on);
      // Opens a done issue again (rework), and shows it ticking.
      for (const id of on.keys()) this.deps.repos.issueTime.addActivity(id, now, now, 'agent');
      if (on.size) this.publish();
      return;
    }
    if (!was) return;
    this.working.delete(agentId);
    for (const [id, since] of was) this.deps.repos.issueTime.addActivity(id, since, now, 'agent');
    if (was.size) this.publish();
  }

  private activity(issueId: string | null, at: number, opts: { publish?: boolean } = {}): void {
    if (!issueId) return;
    this.deps.repos.issueTime.addActivity(issueId, at, at, 'person');
    if (opts.publish !== false) this.publish();
  }

  /** The issue of the agent's latest task from the majordomo, if it named one. */
  private issueOf(agentId: string): string | null {
    const d = this.deps.repos.delegations.list({ workerAgentId: agentId })[0];
    if (!d?.issue) return null;
    this.deps.repos.issueTime.upsertIssue(d.issue);
    return d.issue.id;
  }

  private waitingIssues(): string[] {
    return this.deps.repos.issueTime
      .openIssues()
      .filter((i) => i.waitingSince !== null)
      .map((i) => i.id);
  }

  /** Work under way on the issue, up to now. */
  private liveSpans(issueId: string, now: number): Span[] {
    return [...this.agentSpans(issueId, now), ...this.liveUat(issueId, now)];
  }

  /** What agents working on it now have done since their last save. */
  private agentSpans(issueId: string, now: number): Span[] {
    return [...this.working.values()].flatMap((w) => {
      const since = w.get(issueId);
      return since === undefined ? [] : [[since, now] as Span];
    });
  }

  /** The UAT timer's time on the issue not saved yet, as `saveUat` will count it. */
  private liveUat(issueId: string, now: number): Span[] {
    const t = this.deps.repos.issueTime.uatTimer();
    if (t?.issueId !== issueId) return [];
    const end = uatEnd(t, now);
    // Still running (not cut off by sleep or the cap): live even just after a save, so the time keeps growing.
    return end === now || end > t.lastSeenAt ? [[t.lastSeenAt, end]] : [];
  }

  private publish(): void {
    this.deps.hub.publish({ type: 'time-changed', issues: this.list(), uat: this.uat(), away: this.aways() });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** Where what can count of a time away ends: when the person came back, or AWAY_MAX_MS after they left. */
function countEnd(a: Pick<AwayRecord, 'startAt' | 'endAt'>): number {
  return Math.min(a.endAt, a.startAt + AWAY_MAX_MS);
}

/** When the person wrote their latest message to the majordomo: before it was delivered, if it was queued. */
function lastPersonMessageAt(repos: Repos, leadId: string): number | undefined {
  const m = repos.messages.latest(leadId, 'fromPerson');
  if (!m) return undefined;
  return (m.body.type === 'user' && m.body.queuedAt) || m.createdAt;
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
