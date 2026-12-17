// The person's time in the app, as one timeline (ME-186): every minute they're
// active lands in exactly one place, so nothing counts twice and nothing is
// lost. Time runs from one bit of activity to the next on what they have in
// front of them if it's within HANDS_ON_JOIN_MS; a longer gap, up to IDLE_MS,
// is desk time (see spans.ts), and a longer one still is time away, which the
// app asks about (see time-keeper.ts).
// - In an agent's chat, or a thread, with an issue open: that issue.
// - In a thread with no issue: the thread's, moved onto its issue if it gets
//   one; tagged bill_client, its room's client's Business Operations.
// - On the Time page or in Settings: on no issue (loose), which is desk time.
// - Anywhere else (the majordomo's chat, a room's page, Needs-you): held until
//   they respond to something, then on the issue that's about. So what they
//   read before a response counts with it, wherever they read it. If they leave
//   without one, see placeLeftover.
// - Unless the majordomo says a message is about a client (Business
//   Operations) or a thread, what's on no issue in the end is loose: desk time.
// - A message to the majordomo claims the time up to when they wrote it, and
//   the majordomo says what it was about by the end of its reply: issues,
//   clients (Business Operations) or threads with no issue (held there until
//   one gets an issue). Several share it evenly. If it
//   doesn't say, what the message answers or what the majordomo did with it
//   tells; then the issues it names; else it's unplaced, and the person or the
//   majordomo can still place it.
// - Time with the UAT timer running is the timer's.

import { rebilled, type Reading, type Repos } from '../db';
import { issueKey, sameIssue, type ChatMessage, type IssueRef } from '../../shared/models';
import { writtenAt } from '../../shared/replied';
import { HANDS_ON_JOIN_MS, IDLE_MS, shares, subtract, type Span } from './spans';

/**
 * What the person has in front of them: an agent's chat, a room's page, or the
 * estate's own pages (the Time page, Settings). Null: nothing known. Stored
 * (024_person_time.sql), so don't rename one.
 */
export type View =
  'majordomo' | 'needs-you' | 'estate' | `agent:${string}` | `room:${string}` | `thread:${string}` | null;

/**
 * What a piece of the person's time is for: an issue, Business Operations
 * (null: their own), or a thread with no issue (its time waits there for one).
 */
export type Target = { issueId: string } | { client: string | null } | { threadId: string };

/** The person's messages the majordomo is replying to, and what's known of their subject so far. */
interface Batch {
  /** Each with the issue it answers, if any. */
  messages: Map<string, Set<string>>;
  /** Threads on no issue the person wrote them in (from the thread's own form). */
  threads: Set<string>;
  /** When they wrote the latest. */
  at: number;
  /** What the majordomo says they're about: only this counts, if it does. */
  said: Target[];
  /** Issues of what the majordomo did with them. */
  known: Set<string>;
}

/** Issues the app knows the replied-to messages led to or answer. */
const knownIn = (b: Batch) => new Set([...[...b.messages.values()].flatMap((on) => [...on]), ...b.known]);

const known = (issueIds: Iterable<string>): Target[] =>
  [...issueIds].map((issueId) => ({ issueId: issueKey(issueId) }));

const sameTarget = (a: Target, b: Target) =>
  'issueId' in a
    ? 'issueId' in b && sameIssue(a.issueId, b.issueId)
    : 'threadId' in a
      ? 'threadId' in b && a.threadId === b.threadId
      : 'client' in b && a.client?.toLowerCase() === b.client?.toLowerCase();

export class PersonTime {
  /** When they last used the app, since it started. */
  private last: number | null = null;
  /**
   * What they've had in front of them since then, or since they wrote a message still in the
   * majordomo's queue, each from when: the last is what they have now.
   */
  private views: Array<{ view: View; from: number }> = [{ view: null, from: 0 }];
  private batch: Batch | null = null;
  /** While the app was closed before this run (started): never presence. */
  private closed: Span | null = null;

  constructor(
    private readonly deps: {
      repos: Repos;
      /** The issue of the agent's latest task, if it has one; null for the majordomo. */
      issueOf: (agentId: string) => string | null;
      /** The UAT timer's time not saved yet. */
      liveUat: () => Span[];
      /** When the person wrote each message still waiting for the majordomo. */
      queuedAt: () => number[];
      /** The client whose room it is (or is in), if the app knows. */
      clientOf: (view: View) => string | null;
      /** A thread's issue, and whether its time is its room's client's (bill_client). */
      threadOf: (threadId: string) => { issueId: string | null; billClient: boolean; crew: boolean } | null;
    },
  ) {}

  /**
   * The app started at `at`; it was last known running at `ran` (null: not
   * known, so none of the time before it started counts).
   */
  started(ran: number | null, at: number): void {
    this.closed = [Math.min(ran ?? -Infinity, at), at];
  }

  /** They have something else in front of them. Not activity: the app changes the view by itself too. */
  look(view: View, now: number): void {
    if (this.views.at(-1)!.view !== view) this.views.push({ view, from: now });
  }

  /**
   * They used the app at `at`: the time since they last did counts. Returns
   * the time away that ended, if they were gone longer than IDLE_MS.
   */
  input(at: number): Span | null {
    const { db, issueTime, personTime } = this.deps.repos;
    if (this.last !== null && at <= this.last) return null;
    // Seen and counted together: a crash between them would leave the time it counts uncounted.
    const away = db.transaction(() => {
      // Judged from their last input; but what catchUp counted of it was presence, not away.
      const present = issueTime.lastPresent();
      const seen = issueTime.seen(at);
      // Kept, not in memory: a restart, or a message written before it arriving after, mustn't count it again.
      const counted = issueTime.lastCounted();
      const away: Span | null =
        seen !== null && present !== null && at - seen > IDLE_MS ? [present, at] : null;
      // The first since the app started: from when they were last seen before (stored), so a
      // restart, or a crash that cut off counting the time since, loses none. But for the time
      // the app was closed: they can't have been using it then.
      const from = this.last ?? seen;
      // What it counts changes what logged runs bill then (an issue done while they were here, say).
      rebilled(db, from ?? at, () =>
        personTime.change(() => {
          if (away) personTime.leave(this.lastQueued(at));
          else if (from !== null) {
            const done: Span[] = this.last === null && this.closed ? [this.closed] : [];
            if (counted !== null && counted > from) done.push([from, counted]);
            // Hands-on or desk by the whole gap since they were last seen: that's what they did.
            for (const [s, e] of subtract([[from, at]], done)) this.count(s, e, from);
          }
          this.placeLeftover();
        }),
      );
      return away;
    })();
    this.last = at;
    const since = Math.min(at, ...this.deps.queuedAt());
    this.views = this.views.slice(
      Math.max(
        this.views.findLastIndex((v) => v.from <= since),
        0,
      ),
    );
    this.views[0] = { view: this.views[0]!.view, from: Math.min(since, this.views[0]!.from) };
    // Seen on the issue now: shows it's what they left, or came back to (issuesAround).
    const issue = this.openIssueIn(this.viewAt(at));
    if (issue) issueTime.addPersonTime(issue, [[at, at]]);
    return away;
  }

  /**
   * Counts their time since their last input up to `at` now, as an input now
   * would, while what they have in front of them still takes it (an issue
   * about to be done): only within HANDS_ON_JOIN_MS of their last. Not input:
   * the next is still judged from their last (a time away, or desk time by the
   * whole gap), and counts only what's left after this; a time away starts
   * after it.
   */
  catchUp(at: number): void {
    const last = this.last;
    if (last === null || at - last > HANDS_ON_JOIN_MS) return;
    const { db, issueTime, personTime } = this.deps.repos;
    db.transaction(() => {
      const from = Math.max(last, issueTime.lastCounted() ?? last);
      if (at <= from) return;
      issueTime.counted(at);
      rebilled(db, from, () => personTime.change(() => this.count(from, at, last)));
    })();
  }

  /** The app is closing: that's the last they do in it, and a reply under way won't end. */
  close(now: number): void {
    if (this.last !== null && now - this.last <= IDLE_MS) this.input(now);
    this.settle();
  }

  /**
   * They responded to something about these issues: the time since their last
   * response counts on them, evenly. Reading or a click about a done issue
   * isn't rework (`rework`: this one is).
   */
  respond(issueIds: readonly string[], at: number, opts: { rework?: boolean } = {}): void {
    const { issueTime, personTime } = this.deps.repos;
    const on = [...new Set(issueIds.map(issueKey))].filter((id) =>
      opts.rework ? Boolean(issueTime.issue(id)) : this.takesTime(id),
    );
    if (!on.length) return;
    const targets = on.map((issueId) => ({ issueId }));
    personTime.change(() => {
      personTime.responded(this.viewAt(at), at, { on: targets });
      this.place(
        this.takeHeld(at).map((h) => h.span),
        targets,
        at,
      );
    });
  }

  /**
   * Their message reached the majordomo, or they answered something it asked
   * (`messageId`: the question's card in the chat, if it has one, else it goes
   * with what the majordomo is replying to).
   */
  toMajordomo(messageId: string | null, at: number, known: readonly string[], threadId?: string): void {
    const { personTime } = this.deps.repos;
    const id = messageId ?? [...(this.batch?.messages.keys() ?? [])].at(-1);
    if (!id) return;
    this.batch ??= { messages: new Map(), threads: new Set(), at, said: [], known: new Set() };
    this.batch.messages.set(id, new Set([...(this.batch.messages.get(id) ?? []), ...known.map(issueKey)]));
    if (threadId) this.batch.threads.add(threadId);
    this.batch.at = Math.max(this.batch.at, at);
    personTime.change(() => {
      personTime.responded(this.viewAt(at), at, { messageId: id });
      for (const { span, ...readIn } of this.takeHeld(at))
        personTime.add([span], { place: 'held', messageId: id, ...readIn });
    });
  }

  /**
   * Their message never went after all: its time waits for what they do next,
   * or, if they've left since they read it, goes by placeLeftover.
   */
  unsent(messageId: string): void {
    this.deps.repos.personTime.unsent(messageId);
    if (this.batch?.messages.delete(messageId) && !this.batch.messages.size) this.batch = null;
  }

  /** Whether the majordomo is replying to them now (to this message of theirs, if given). */
  replying(messageId?: string): boolean {
    return this.batch !== null && (messageId === undefined || this.batch.messages.has(messageId));
  }

  /** When they wrote what the majordomo is replying to. */
  wroteAt(): number | null {
    return this.batch?.at ?? null;
  }

  /** What the majordomo is replying to led to this issue (it planned it, say). */
  known(issueId: string): void {
    this.batch?.known.add(issueKey(issueId));
  }

  /** The majordomo says what it's replying to is about these (more than one call adds up). */
  say(targets: readonly Target[]): void {
    for (const t of targets)
      if (this.batch && !this.batch.said.some((s) => sameTarget(s, t)))
        this.batch.said.push('issueId' in t ? { issueId: issueKey(t.issueId) } : t);
  }

  /**
   * The issue is being closed: what the majordomo is replying to goes in with
   * it, if it's about it. `assume`: it is, unless the majordomo said otherwise
   * (it's the one closing it).
   */
  closing(issueId: string, assume: boolean): void {
    issueId = issueKey(issueId);
    const b = this.batch;
    if (!b) return;
    const on = b.said.length
      ? b.said.some((t) => 'issueId' in t && sameIssue(t.issueId, issueId))
      : knownIn(b).has(issueId) || assume;
    if (!on) return;
    b.known.add(issueId);
    this.settle();
  }

  /** The majordomo's reply ended: the time of the messages it was to goes where it belongs. */
  settle(): void {
    const b = this.batch;
    if (!b) return;
    this.batch = null;
    this.placeMessages(
      [...b.messages.keys()],
      b.said,
      [...known(knownIn(b)), ...[...b.threads].map((threadId) => ({ threadId }))],
      b.at,
    );
  }

  /** The app quit in the middle of a reply: its messages' time goes by what they say themselves. */
  settleLeft(about: (messageId: string) => Target[]): void {
    for (const id of this.deps.repos.personTime.waitingMessages()) {
      if (this.replying(id)) continue;
      const m = this.deps.repos.messages.get(id);
      this.placeMessages([id], [], about(id), m ? writtenAt(m) : Infinity);
    }
  }

  /**
   * Places one earlier message's time that's still unplaced. Says whether
   * there was any. On an issue done since they wrote it, only with `rework`.
   */
  placeMessage(messageId: string, targets: readonly Target[], opts: { rework?: boolean } = {}): boolean {
    const { personTime, messages } = this.deps.repos;
    const m = messages.get(messageId);
    const on = opts.rework || !m ? targets : targets.filter((t) => !this.doneSince(t, writtenAt(m)));
    if (!on.length) return false;
    return personTime.change(() => {
      const spans = personTime.takeMessages([messageId]).map((r) => r.span);
      personTime.messagesWereAbout([messageId], on);
      if (!spans.length) return false;
      this.place(spans, on, null);
      return true;
    });
  }

  /**
   * Done since `at`: what they wrote then is about the work logged with it, not
   * new work. Open again since (an agent's rework started) doesn't change that.
   */
  doneSince(t: Target, at: number): boolean {
    if (!('issueId' in t)) return false;
    return (this.deps.repos.issueTime.lastCompletedAt(t.issueId) ?? -1) >= at;
  }

  /** `known`: what the app knows they're about, when the majordomo says nothing. */
  private placeMessages(ids: string[], said: readonly Target[], known: readonly Target[], at: number): void {
    const { issueTime, personTime, messages } = this.deps.repos;
    const named = () =>
      ids.flatMap((id) => {
        const m = messages.get(id);
        // Any case ("me-4" is ME-4); only ids of issues the app keeps count.
        return [...(m ? messageText(m) : '').matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/gi)].map((x) => issueKey(x[0]));
      });
    const first = said.length
      ? said
      : known.length
        ? known
        : [...new Set(named())].filter((id) => issueTime.issue(id)).map((issueId) => ({ issueId }));
    const targets = first.filter((t) => !this.doneSince(t, at));
    personTime.change(() => {
      if (targets.length) {
        personTime.messagesWereAbout(ids, targets);
        const spans = personTime.takeMessages(ids).map((r) => r.span);
        return this.place(spans, targets, null);
      }
      for (const messageId of ids)
        for (const { span, ...readIn } of personTime.takeMessages([messageId]))
          personTime.add([span], { place: 'unplaced', messageId, ...readIn });
    });
  }

  /** Puts time on these, evenly. `at`: when they were on them, which opens the issues even with no time. */
  private place(spans: readonly Span[], targets: readonly Target[], at: number | null): void {
    const { issueTime, personTime } = this.deps.repos;
    const parts = shares(spans, targets.length);
    targets.forEach((t, i) => {
      const part = parts[i]!;
      if ('issueId' in t) issueTime.addPersonTime(t.issueId, at === null ? part : [...part, [at, at]]);
      else if ('threadId' in t) this.onThread(part, t.threadId);
      else personTime.add(part, { place: 'business', client: t.client && this.spelled(t.client) });
    });
  }

  /**
   * Time on a thread: on its issue if it has one by now (done: it's loose),
   * its room's client's Business Operations if tagged bill_client, else held
   * on the thread until it gets an issue, or till the day is over
   * (PersonTimeRepo.settleThreads). A room's crew thread never gets
   * one, so its time is loose.
   */
  private onThread(spans: readonly Span[], threadId: string): void {
    const { issueTime, personTime } = this.deps.repos;
    const thread = this.deps.threadOf(threadId);
    if (thread?.issueId) {
      if (this.takesTime(thread.issueId)) issueTime.addPersonTime(thread.issueId, spans);
      else personTime.add(spans, { place: 'loose' });
    } else if (thread?.billClient)
      personTime.add(spans, { place: 'business', client: this.deps.clientOf(`thread:${threadId}`) });
    else if (thread && !thread.crew) personTime.add(spans, { place: 'thread', threadId });
    else personTime.add(spans, { place: 'loose' });
  }

  /** The client as it's been written before, so one doesn't become two. */
  private spelled(client: string): string {
    const name = client.trim();
    return this.deps.repos.personTime.clients().find((c) => c.toLowerCase() === name.toLowerCase()) ?? name;
  }

  /**
   * Time waiting for a response, up to `at`. What they spent up to writing a
   * message that's still in the majordomo's queue is left for that message.
   */
  private takeHeld(at: number): Reading[] {
    this.placeLeftover();
    return this.deps.repos.personTime.takeHeld(this.lastQueued(at), at);
  }

  /** When they wrote the last message up to `at` that's still in the majordomo's queue; 0 if none is. */
  private lastQueued(at: number): number {
    return Math.max(0, ...this.deps.queuedAt().filter((q) => q <= at));
  }

  /**
   * They left (over IDLE_MS) without responding to what they'd been reading:
   * each place's goes to what they last responded to there, unless that's
   * done (with a message nothing is known about yet, if that's what it was).
   * Else it's desk time on nothing (loose): it bills only the agents running then.
   * The one place this rule is. If a message they wrote before leaving is
   * still in the majordomo's queue, it waits for that: it may be the last.
   */
  private placeLeftover(): void {
    const { personTime } = this.deps.repos;
    const upTo = Math.min(...this.deps.queuedAt());
    personTime.placingLeft(upTo, () => {
      for (const reading of personTime.takeLeft(upTo)) this.placeLeft(reading);
    });
  }

  private placeLeft({ span, ...readIn }: Reading): void {
    const { personTime } = this.deps.repos;
    const { seenIn } = readIn;
    const last = personTime.lastResponse(seenIn, span[1]);
    if (last?.messageId && !last.on) {
      const { messageId } = last;
      // With the message's own time, which settle (or placing it) takes.
      if (this.replying(messageId)) personTime.add([span], { place: 'held', messageId, ...readIn });
      else personTime.add([span], { place: 'unplaced', messageId, ...readIn });
      return;
    }
    const on = (last?.on ?? []).filter((t) => !('issueId' in t) || this.takesTime(t.issueId));
    if (on.length) this.place([span], on, null);
    else personTime.add([span], { place: 'loose' });
  }

  /**
   * Counts the time from `from` to `to` on what they had in front of them, but
   * for UAT. With the gap since their input before (`since`) over
   * HANDS_ON_JOIN_MS, it's desk time instead.
   */
  private count(from: number, to: number, since = from): void {
    const { issueTime, personTime } = this.deps.repos;
    const uat = [...issueTime.uatTimeIn(from, to), ...this.deps.liveUat()];
    if (to - since > HANDS_ON_JOIN_MS) {
      const spans = subtract([[from, to]], uat).filter(([s, e]) => e > s);
      if (spans.length) personTime.add(spans, { place: 'desk' });
      return;
    }
    this.views.forEach(({ view, from: start }, i) => {
      const end = Math.min(to, this.views[i + 1]?.from ?? to);
      const spans = subtract([[Math.max(from, start), end]], uat).filter(([s, e]) => e > s);
      if (!spans.length) return;
      const issue = this.openIssueIn(view);
      const thread = view?.startsWith('thread:') ? this.deps.threadOf(view.slice('thread:'.length)) : null;
      if (issue) issueTime.addPersonTime(issue, spans);
      else if (view === 'estate') personTime.add(spans, { place: 'loose' });
      else if (thread && !thread.issueId) this.onThread(spans, view!.slice('thread:'.length));
      // The client as of now: after a restart, Linear may not have told it yet.
      else
        personTime.add(spans, {
          place: 'held',
          messageId: null,
          seenIn: view,
          client: this.deps.clientOf(view),
          left: false,
        });
    });
  }

  /** The issue of the chat or thread they have open, unless it's done: looking back at a done one isn't rework. */
  private openIssueIn(view: View): string | null {
    const id = view?.startsWith('agent:')
      ? this.deps.issueOf(view.slice('agent:'.length))
      : view?.startsWith('thread:')
        ? (this.deps.threadOf(view.slice('thread:'.length))?.issueId ?? null)
        : null;
    return id && this.takesTime(id) ? id : null;
  }

  /** What they had in front of them at `at`. */
  private viewAt(at: number): View {
    return (this.views.findLast((v) => v.from <= at) ?? this.views[0]!).view;
  }

  private takesTime(issueId: string): boolean {
    return this.deps.repos.issueTime.takesTime(issueId);
  }
}

/** The person's words, or the question they answered (an ask_papa card, in chats from before ME-224). */
export function messageText(m: ChatMessage): string {
  if (m.body.type === 'user') return m.body.text;
  const input = m.body.type === 'tool' ? (m.body.input as { question?: unknown } | null) : null;
  return typeof input?.question === 'string' ? input.question : '';
}

/** An issue as the app keeps it, without its time. */
export const refOf = (i: IssueRef): IssueRef => ({ id: issueKey(i.id), title: i.title, url: i.url });
