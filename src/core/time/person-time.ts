// The person's time in the app, as one timeline (ME-186): every minute they're
// active lands in exactly one place, so nothing counts twice and nothing is
// lost. Time runs from one bit of activity to the next if it's within IDLE_MS
// (a longer gap is time away, which the app asks about: see time-keeper.ts).
// - In an agent's chat with an issue open: that issue.
// - On the Time page or in Settings: Business Operations.
// - Anywhere else (the majordomo's chat, a room's page, Needs-you): held until
//   they respond to something, then on the issue that's about. So what they
//   read before a response counts with it, wherever they read it. If they leave
//   without one, see placeLeftover.
// - A message to the majordomo claims the time up to when they wrote it, and
//   the majordomo says what it was about by the end of its reply: issues,
//   clients (Business Operations) or neither. Several share it evenly. If it
//   doesn't say, what the message answers or what the majordomo did with it
//   tells; then the issues it names; else it's unplaced, and the person or the
//   majordomo can still place it.
// - Time with the UAT timer running is the timer's.

import type { ReadIn, Repos } from '../db';
import type { ChatMessage, IssueRef } from '../../shared/models';
import { IDLE_MS, shares, subtract, type Span } from './spans';

/**
 * What the person has in front of them: an agent's chat, a room's page, or the
 * estate's own pages (the Time page, Settings). Null: nothing known. Stored
 * (024_person_time.sql), so don't rename one.
 */
export type View = 'majordomo' | 'needs-you' | 'estate' | `agent:${string}` | `room:${string}` | null;

/** What a piece of the person's time is for: an issue, or Business Operations (null: their own). */
export type Target = { issueId: string } | { client: string | null };

/** The person's messages the majordomo is replying to, and what's known of their subject so far. */
interface Batch {
  /** Each with the issue it answers, if any. */
  messages: Map<string, Set<string>>;
  /** When they wrote the latest. */
  at: number;
  /** What the majordomo says they're about: only this counts, if it does. */
  said: Target[];
  /** Issues of what the majordomo did with them. */
  known: Set<string>;
}

/** Issues the app knows the replied-to messages led to or answer. */
const knownIn = (b: Batch) => new Set([...[...b.messages.values()].flatMap((on) => [...on]), ...b.known]);

const sameTarget = (a: Target, b: Target) =>
  'issueId' in a
    ? 'issueId' in b && a.issueId === b.issueId
    : !('issueId' in b) && a.client?.toLowerCase() === b.client?.toLowerCase();

export class PersonTime {
  /** When they last used the app, since it started. */
  private last: number | null = null;
  /**
   * What they've had in front of them since then, or since they wrote a message still in the
   * majordomo's queue, each from when: the last is what they have now.
   */
  private views: Array<{ view: View; from: number }> = [{ view: null, from: 0 }];
  private batch: Batch | null = null;
  /** Stretches they left without a response whose reading isn't placed yet (see placeLeftover). */
  private left: Span[] = [];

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
    },
  ) {}

  /** They have something else in front of them. Not activity: the app changes the view by itself too. */
  look(view: View, now: number): void {
    if (this.views.at(-1)!.view !== view) this.views.push({ view, from: now });
  }

  /**
   * They used the app at `at`: the time since they last did counts. Returns
   * the time away that ended, if they were gone longer than IDLE_MS.
   */
  input(at: number): Span | null {
    const { issueTime, personTime } = this.deps.repos;
    if (this.last !== null && at <= this.last) return null;
    const seen = issueTime.seen(at);
    const away: Span | null = seen !== null && at - seen > IDLE_MS ? [seen, at] : null;
    const from = this.last;
    personTime.change(() => {
      if (away) this.left.push([this.lastQueued(at), at]);
      else if (from !== null) this.count(from, at);
      this.placeLeftover();
    });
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

  /** The app is closing: that's the last they do in it, and a reply under way won't end. */
  close(now: number): void {
    if (this.last !== null && now - this.last <= IDLE_MS) this.input(now);
    this.placeLeftover();
    this.settle();
  }

  /**
   * They responded to something about these issues: the time since their last
   * response counts on them, evenly. Reading or a click about a done issue
   * isn't rework (`rework`: this one is).
   */
  respond(issueIds: readonly string[], at: number, opts: { rework?: boolean } = {}): void {
    const { issueTime, personTime } = this.deps.repos;
    const on = [...new Set(issueIds)].filter(
      (id) =>
        issueTime.issue(id) && (opts.rework || this.isOpen(id) || issueTime.lastCompletedAt(id) === null),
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
  toMajordomo(messageId: string | null, at: number, known: readonly string[]): void {
    const { personTime } = this.deps.repos;
    const id = messageId ?? [...(this.batch?.messages.keys() ?? [])].at(-1);
    if (!id) return;
    this.batch ??= { messages: new Map(), at, said: [], known: new Set() };
    this.batch.messages.set(id, new Set([...(this.batch.messages.get(id) ?? []), ...known]));
    this.batch.at = Math.max(this.batch.at, at);
    personTime.change(() => {
      personTime.responded(this.viewAt(at), at, { messageId: id });
      for (const { span, ...readIn } of this.takeHeld(at))
        personTime.add([span], { place: 'held', messageId: id, ...readIn });
    });
  }

  /** Their message never went after all: its time waits for what they do next. */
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
    this.batch?.known.add(issueId);
  }

  /** The majordomo says what it's replying to is about these (more than one call adds up). */
  say(targets: readonly Target[]): void {
    for (const t of targets)
      if (this.batch && !this.batch.said.some((s) => sameTarget(s, t))) this.batch.said.push(t);
  }

  /**
   * The issue is being closed: what the majordomo is replying to goes in with
   * it, if it's about it. `assume`: it is, unless the majordomo said otherwise
   * (it's the one closing it).
   */
  closing(issueId: string, assume: boolean): void {
    const b = this.batch;
    if (!b) return;
    const on = b.said.length
      ? b.said.some((t) => 'issueId' in t && t.issueId === issueId)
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
    this.placeMessages([...b.messages.keys()], b.said, [...knownIn(b)], b.at);
  }

  /** The app quit in the middle of a reply: its messages' time goes by what they say themselves. */
  settleLeft(known: (messageId: string) => string[]): void {
    for (const id of this.deps.repos.personTime.waitingMessages()) {
      if (this.replying(id)) continue;
      const m = this.deps.repos.messages.get(id);
      this.placeMessages([id], [], known(id), m ? writtenAt(m) : Infinity);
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
      const spans = personTime.takeMessages([messageId]);
      personTime.messagesWereAbout([messageId], on);
      if (!spans.length) return false;
      this.place(spans, on, null);
      return true;
    });
  }

  /** Done since `at`: what they wrote then is about the work logged with it, not new work. */
  doneSince(t: Target, at: number): boolean {
    if (!('issueId' in t) || this.isOpen(t.issueId)) return false;
    return (this.deps.repos.issueTime.lastCompletedAt(t.issueId) ?? -1) >= at;
  }

  private placeMessages(ids: string[], said: readonly Target[], known: string[], at: number): void {
    const { issueTime, personTime, messages } = this.deps.repos;
    const named = () =>
      ids.flatMap((id) => {
        const m = messages.get(id);
        return [...(m ? messageText(m) : '').matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/g)].map((x) => x[0]);
      });
    const first = said.length
      ? said
      : (known.length ? known : [...new Set(named())].filter((id) => issueTime.issue(id))).map((issueId) => ({
          issueId,
        }));
    const targets = first.filter((t) => !this.doneSince(t, at));
    personTime.change(() => {
      if (targets.length) {
        personTime.messagesWereAbout(ids, targets);
        return this.place(personTime.takeMessages(ids), targets, null);
      }
      for (const id of ids)
        personTime.add(personTime.takeMessages([id]), { place: 'unplaced', messageId: id });
    });
  }

  /** Puts time on these, evenly. `at`: when they were on them, which opens the issues even with no time. */
  private place(spans: readonly Span[], targets: readonly Target[], at: number | null): void {
    const { issueTime, personTime } = this.deps.repos;
    const parts = shares(spans, targets.length);
    targets.forEach((t, i) => {
      const part = parts[i]!;
      if ('issueId' in t) issueTime.addPersonTime(t.issueId, at === null ? part : [...part, [at, at]]);
      else personTime.add(part, { place: 'business', client: t.client && this.spelled(t.client) });
    });
  }

  /** The client as it's been written before, so one doesn't become two. */
  private spelled(client: string): string {
    const name = client.trim();
    return this.deps.repos.personTime.clients().find((c) => c.toLowerCase() === name.toLowerCase()) ?? name;
  }

  /**
   * Time waiting for a response, up to `at`. What they spent up to writing a
   * message that's still in the majordomo's queue is left for that message, and
   * what they left without a response for placeLeftover.
   */
  private takeHeld(at: number): Array<ReadIn & { span: Span }> {
    this.placeLeftover();
    const left = this.left.map(([, to]) => to).filter((to) => to <= at);
    return this.deps.repos.personTime.takeHeld(Math.max(this.lastQueued(at), ...left), at);
  }

  /** When they wrote the last message up to `at` that's still in the majordomo's queue; 0 if none is. */
  private lastQueued(at: number): number {
    return Math.max(0, ...this.deps.queuedAt().filter((q) => q <= at));
  }

  /**
   * They left (over IDLE_MS) without responding to what they'd been reading:
   * each place's goes to what they last responded to there, if it's still
   * open (with a message nothing is known about yet, if that's what it was).
   * Else it's Business Operations: of the client whose room it is, if known.
   * The one place this rule is. If a message they wrote before leaving is
   * still in the majordomo's queue, it waits for that: it may be the last.
   */
  private placeLeftover(): void {
    const ready = this.left.filter(([, to]) => !this.lastQueued(to));
    if (!ready.length) return;
    this.left = this.left.filter((l) => !ready.includes(l));
    this.deps.repos.personTime.change(() => {
      for (const [from, to] of ready) this.placeLeftIn(from, to);
    });
  }

  private placeLeftIn(from: number, to: number): void {
    const { personTime } = this.deps.repos;
    for (const { span, seenIn, client } of personTime.takeHeld(from, to)) {
      const last = personTime.lastResponse(seenIn, span[1]);
      if (last?.messageId && !last.on) {
        const { messageId } = last;
        // With the message's own time, which settle (or placing it) takes.
        if (this.replying(messageId)) personTime.add([span], { place: 'held', messageId, seenIn, client });
        else personTime.add([span], { place: 'unplaced', messageId });
        continue;
      }
      const on = (last?.on ?? []).filter((t) => !('issueId' in t) || this.isOpen(t.issueId));
      this.place([span], on.length ? on : [{ client: client ?? this.deps.clientOf(seenIn) }], null);
    }
  }

  /** Counts the time from `from` to `to` on what they had in front of them, but for UAT. */
  private count(from: number, to: number): void {
    const { issueTime, personTime } = this.deps.repos;
    const uat = [...issueTime.uatTimeIn(from, to), ...this.deps.liveUat()];
    this.views.forEach(({ view, from: start }, i) => {
      const end = Math.min(to, this.views[i + 1]?.from ?? to);
      const spans = subtract([[Math.max(from, start), end]], uat).filter(([s, e]) => e > s);
      if (!spans.length) return;
      const issue = this.openIssueIn(view);
      if (issue) issueTime.addPersonTime(issue, spans);
      else if (view === 'estate') personTime.add(spans, { place: 'business', client: null });
      // The client as of now: after a restart, Linear may not have told it yet.
      else
        personTime.add(spans, {
          place: 'held',
          messageId: null,
          seenIn: view,
          client: this.deps.clientOf(view),
        });
    });
  }

  /** The issue of the chat they have open, if it's still open: looking back at a done one isn't rework. */
  private openIssueIn(view: View): string | null {
    const id = view?.startsWith('agent:') ? this.deps.issueOf(view.slice('agent:'.length)) : null;
    return id && this.isOpen(id) ? id : null;
  }

  /** What they had in front of them at `at`. */
  private viewAt(at: number): View {
    return (this.views.findLast((v) => v.from <= at) ?? this.views[0]!).view;
  }

  private isOpen(issueId: string): boolean {
    return this.deps.repos.issueTime.isOpen(issueId);
  }
}

/** When the person wrote a message: before it was delivered, if it was queued. */
export const writtenAt = (m: ChatMessage): number =>
  (m.body.type === 'user' && m.body.queuedAt) || m.createdAt;

/** The person's words, or the question they answered (its ask_papa card). */
export function messageText(m: ChatMessage): string {
  if (m.body.type === 'user') return m.body.text;
  const input = m.body.type === 'tool' ? (m.body.input as { question?: unknown } | null) : null;
  return typeof input?.question === 'string' ? input.question : '';
}

/** An issue as the app keeps it, without its time. */
export const refOf = (i: IssueRef): IssueRef => ({ id: i.id, title: i.title, url: i.url });
