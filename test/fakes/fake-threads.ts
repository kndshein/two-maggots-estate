// In-memory stand-ins for the threads contracts (src/core/threads/types.ts), so
// each part of ME-224 can be tested before the others land: the repos (the
// real ones are over SQLite), the peers the threads service calls, and a
// simple threads service for the majordomo's tools and the window to run on.

import type {
  AskFilter,
  IAskRepo,
  IThreadLinkRepo,
  IThreadRepo,
  IThreadService,
  ThreadPeers,
} from '../../src/core/threads/types';
import { APP_SENDER, type ChatMessage, type IssueRef } from '../../src/shared/models';
import {
  answerOf,
  crewTitle,
  isAnswered,
  type Ask,
  type AskPayload,
  type AskRow,
  type MessageThreads,
  type NeedsYouRow,
  type NewThreadLink,
  type Thread,
  type ThreadEntry,
  type ThreadHistory,
  type ThreadLink,
  type ThreadRow,
  type ThreadSummary,
  type ThreadTarget,
} from '../../src/shared/threads';

/** A clock tests move by hand: each read is a millisecond on. */
export function fakeClock(start = 1_000) {
  let t = start;
  return () => t++;
}

export class FakeThreadRepo implements IThreadRepo {
  readonly rows: ThreadRow[] = [];
  readonly issues = new Map<string, IssueRef>();
  private next = 1;
  /** Moves a thread's asks and links into another (setIssue merging two), set by FakeThreadService.create. */
  merge: (from: string, into: string) => void = () => undefined;
  constructor(private readonly now: () => number = fakeClock()) {}

  get(id: string) {
    return this.rows.find((r) => r.id === id);
  }
  forIssue(issue: IssueRef) {
    this.issues.set(issue.id, issue);
    return (
      this.rows.find((r) => r.issueId === issue.id) ??
      this.push({ issueId: issue.id, title: null, roomId: null, crew: false })
    );
  }
  create(input: { title: string; roomId: string | null }) {
    return this.push({ issueId: null, title: input.title, roomId: input.roomId, crew: false });
  }
  forCrew(roomId: string) {
    return (
      this.rows.find((r) => r.crew && r.roomId === roomId) ??
      this.push({ issueId: null, title: null, roomId, crew: true })
    );
  }
  setIssue(threadId: string, issue: IssueRef) {
    const row = this.get(threadId);
    if (!row) throw new Error(`No thread ${threadId}.`);
    if (row.crew) throw new Error("A crew thread isn't about an issue.");
    this.issues.set(issue.id, issue);
    const kept = this.rows.find((r) => r.issueId === issue.id);
    if (kept && kept !== row) {
      this.merge(threadId, kept.id);
      this.rows.splice(this.rows.indexOf(row), 1);
      return kept;
    }
    return Object.assign(row, { issueId: issue.id, title: null, roomId: null });
  }
  list() {
    return [...this.rows];
  }
  private push(r: Omit<ThreadRow, 'id' | 'createdAt'>): ThreadRow {
    const row = { ...r, id: `thread-${this.next++}`, createdAt: this.now() };
    this.rows.push(row);
    return row;
  }
}

export class FakeAskRepo implements IAskRepo {
  readonly rows: AskRow[] = [];
  private next = 1;
  constructor(private readonly now: () => number = fakeClock()) {}

  add(agentId: string, threadId: string, payload: AskPayload, id = `ask-${this.next++}`) {
    const row = { ...payload, id, agentId, threadId, createdAt: this.now(), resolvedAt: null } as AskRow;
    this.rows.push(row);
    return row;
  }
  get(id: string) {
    return this.rows.find((r) => r.id === id);
  }
  open() {
    return this.rows.filter((r) => r.resolvedAt === null);
  }
  inThread(threadId: string) {
    return this.rows.filter((r) => r.threadId === threadId);
  }
  update(id: string, payload: AskPayload) {
    const i = this.rows.findIndex((r) => r.id === id);
    const row = this.rows[i];
    if (!row) return;
    const { agentId, threadId, createdAt, resolvedAt } = row;
    this.rows[i] = { ...payload, id, agentId, threadId, createdAt, resolvedAt } as AskRow;
  }
  setAnswer(id: string, answer: string) {
    const row = this.get(id);
    if (row && isAnswered(row.kind)) (row as { answer?: string }).answer = answer;
  }
  resolve(ids: readonly string[], at = this.now()) {
    let n = 0;
    for (const r of this.rows)
      if (ids.includes(r.id) && r.resolvedAt === null) {
        r.resolvedAt = at;
        n++;
      }
    return n;
  }
  reopen(ids: readonly string[]) {
    for (const r of this.rows) if (ids.includes(r.id)) r.resolvedAt = null;
  }
}

export class FakeThreadLinkRepo implements IThreadLinkRepo {
  readonly rows: ThreadLink[] = [];
  private seq = 0;
  constructor(
    private readonly asks: IAskRepo,
    private readonly now: () => number = fakeClock(),
  ) {}

  add(link: NewThreadLink) {
    const same = this.rows.find(
      (l) =>
        l.messageId === link.messageId &&
        l.role === link.role &&
        l.threadId === link.threadId &&
        l.askId === link.askId &&
        l.under === link.under,
    );
    if (same) return same;
    const row = { ...link, seq: ++this.seq, at: link.at ?? this.now() };
    this.rows.push(row);
    return row;
  }
  removeIn(messageId: string, threadId: string) {
    const i = this.rows.findIndex(
      (l) => l.role === 'in' && l.messageId === messageId && l.threadId === threadId,
    );
    if (i >= 0) this.rows.splice(i, 1);
  }
  removeSettles(messageId: string) {
    const gone = this.rows.filter((l) => l.role === 'settles' && l.messageId === messageId);
    for (const l of gone) this.rows.splice(this.rows.indexOf(l), 1);
    return gone.map((l) => l.askId!);
  }
  of(messageId: string) {
    return this.rows.filter((l) => l.messageId === messageId);
  }
  inThread(threadId: string) {
    const asks = new Set(this.asks.inThread(threadId).map((a) => a.id));
    const own = this.rows.filter((l) => l.threadId === threadId || (l.askId !== null && asks.has(l.askId)));
    const messages = new Set(own.map((l) => l.messageId));
    return this.rows.filter((l) => own.includes(l) || (l.under !== null && messages.has(l.under)));
  }
  forAsk(askId: string) {
    return this.rows.filter((l) => l.askId === askId);
  }
  lastSeq() {
    return this.seq;
  }
}

/** Peers that record what the service sent, with every answer settable. */
export function fakeThreadPeers(over: Partial<ThreadPeers> = {}) {
  const sent = {
    toAgent: [] as { ask: AskRow; answer: string | string[] }[],
    toMajordomo: [] as { text: string; threadId: string; answering?: string }[],
  };
  let n = 0;
  const peers: ThreadPeers = {
    leadId: () => 'lead',
    issue: () => undefined,
    roomName: () => undefined,
    roomOfIssue: () => null,
    isLive: (ask) => ask.kind === 'permission',
    onlyThePerson: (ask) => ask.kind === 'permission' && Boolean(ask.plan || ask.personOnly),
    settled: () => false,
    toAgent: async (ask, answer) => {
      sent.toAgent.push({ ask, answer });
    },
    toMajordomo: async (text, to) => {
      sent.toMajordomo.push({ text, ...to });
      return {
        id: `sent-${++n}`,
        agentId: 'lead',
        role: 'user',
        body: { type: 'user', text },
        createdAt: 1_000_000 + n,
      } as ChatMessage;
    },
    unsent: () => undefined,
    lastError: () => null,
    dismissError: () => undefined,
    ...over,
  };
  return { peers, sent };
}

/** How a link ranks, for a history entry's role: answers and settles over asks over in. */
const RANK: Record<ThreadEntry['role'], number> = { in: 0, updates: 1, asks: 2, settles: 3, answers: 4 };

/**
 * A simple threads service over the fake repos, for tests of the parts that
 * call one (the majordomo's tools, the window). It follows the contract's
 * rules but none of the real one's edge cases; `messages` stands in for the
 * chats.
 */
export class FakeThreadService implements IThreadService {
  readonly messages = new Map<string, ChatMessage>();
  private readonly listeners = new Set<(messageIds: string[]) => void>();
  /** Asks whose answer is on its way. */
  private readonly answering = new Set<string>();

  constructor(
    readonly threads: IThreadRepo,
    readonly asks: IAskRepo,
    readonly links: IThreadLinkRepo,
    readonly peers: ThreadPeers,
  ) {}

  static create(peers: ThreadPeers = fakeThreadPeers().peers) {
    const now = fakeClock();
    const asks = new FakeAskRepo(now);
    const links = new FakeThreadLinkRepo(asks, now);
    const threads = new FakeThreadRepo(now);
    threads.merge = (from, into) => {
      for (const a of asks.rows) if (a.threadId === from) a.threadId = into;
      for (const l of links.rows) if (l.threadId === from) l.threadId = into;
    };
    return new FakeThreadService(threads, asks, links, peers);
  }

  get(threadId: string): Thread | undefined {
    const row = this.threads.get(threadId);
    if (!row) return undefined;
    const issue = row.issueId ? (this.peers.issue(row.issueId) ?? null) : null;
    const crewOf = row.crew && row.roomId ? crewTitle(this.peers.roomName(row.roomId) ?? row.roomId) : null;
    return {
      id: row.id,
      issue,
      title: issue?.title ?? crewOf ?? row.title ?? row.issueId ?? '',
      roomId: row.issueId ? this.peers.roomOfIssue(row.issueId) : row.roomId,
      ...(row.crew ? { crew: true as const } : {}),
      createdAt: row.createdAt,
    };
  }

  /** The majordomo's own asks and the app's (plans, queued work), whose answers go to the majordomo. */
  private majordomos(row: AskRow) {
    return row.agentId === this.peers.leadId() || row.agentId === APP_SENDER;
  }

  private shown(row: AskRow): Ask {
    const asked = this.links.forAsk(row.id).filter((l) => l.role === 'asks' || l.role === 'updates');
    const fromAgent = row.kind !== 'crew' && !this.majordomos(row);
    const waitsOn =
      (fromAgent && !asked.length && !this.peers.onlyThePerson(row)) ||
      (!fromAgent && row.kind !== 'crew' && this.answering.has(row.id))
        ? 'majordomo'
        : 'papa';
    const ask: Ask = { ...row, waitsOn };
    const last = asked.at(-1);
    if (last) ask.messageId = last.messageId;
    if (row.kind === 'permission' && !this.peers.isLive(row)) ask.late = true;
    if (this.answering.has(row.id)) ask.inHand = true;
    const unsent = this.peers.unsent(row);
    if (unsent) ask.unsent = unsent;
    return ask;
  }

  openAsks(filter: AskFilter = {}): Ask[] {
    return this.asks
      .open()
      .filter((a) => (filter.agentId ? a.agentId === filter.agentId : true))
      .filter((a) => (filter.threadId ? a.threadId === filter.threadId : true))
      .map((a) => this.shown(a))
      .filter((a) => (filter.waitsOn ? a.waitsOn === filter.waitsOn : true));
  }

  summaries(): ThreadSummary[] {
    const out: ThreadSummary[] = [];
    for (const row of this.threads.list()) {
      const thread = this.get(row.id)!;
      const links = this.links.inThread(row.id).filter((l) => l.role !== 'details');
      const asks = this.openAsks({ threadId: row.id });
      const all = this.asks.inThread(row.id);
      if (!links.length && !all.length) continue;
      const msgs = links
        .map((l) => this.messages.get(l.messageId))
        .filter((m) => m !== undefined)
        .sort((a, b) => a.createdAt - b.createdAt);
      const lead = msgs
        .filter((m) => m.agentId === this.peers.leadId() && m.body.type === 'assistant')
        .at(-1);
      const m = lead ?? msgs.filter((m) => m.body.type === 'user' && !m.body.from).at(-1);
      const text = m && (m.body.type === 'assistant' || m.body.type === 'user') ? m.body.text : '';
      const lastAt = Math.max(
        row.createdAt,
        ...links.map((l) => l.at),
        ...all.flatMap((a) => (a.resolvedAt === null ? [a.createdAt] : [a.createdAt, a.resolvedAt])),
      );
      out.push({
        thread,
        asks,
        latest: m ? { messageId: m.id, text, at: m.createdAt, from: lead ? 'majordomo' : 'person' } : null,
        lastAt,
      });
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  waiting(): NeedsYouRow[] {
    const rows: NeedsYouRow[] = this.summaries()
      .filter((s) => s.asks.some((a) => a.waitsOn === 'papa'))
      .map((summary) => ({ kind: 'thread', summary }));
    const error = this.peers.lastError();
    const lead = this.peers.leadId();
    if (error && lead) rows.unshift({ kind: 'error', error: { agentId: lead, ...error } });
    return rows;
  }

  history(threadId: string): ThreadHistory {
    const thread = this.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    const entries = new Map<string, ThreadEntry>();
    const links = this.links.inThread(threadId);
    for (const l of links) {
      if (l.role === 'details') continue;
      const message = this.messages.get(l.messageId);
      if (!message) continue;
      const e = entries.get(l.messageId) ?? { message, role: l.role, askIds: [], part: null, details: [] };
      if (RANK[l.role] > RANK[e.role]) e.role = l.role;
      if (l.askId) e.askIds.push(l.askId);
      if (l.part) e.part = l.part;
      entries.set(l.messageId, e);
    }
    for (const l of links) {
      const m = l.role === 'details' && l.under ? this.messages.get(l.messageId) : undefined;
      if (m) entries.get(l.under!)?.details.push(m);
    }
    const asks = this.asks.inThread(threadId).map((a) => this.shown(a));
    const all = [...entries.values()].sort((a, b) => a.message.createdAt - b.message.createdAt);
    return { thread, entries: all, asks };
  }

  resolve(target: ThreadTarget): Thread {
    let id: string;
    if ('id' in target) {
      if (!this.threads.get(target.id)) throw new Error(`No thread ${target.id}.`);
      id = target.id;
    } else if ('issueId' in target) {
      const issue = this.peers.issue(target.issueId) ?? {
        id: target.issueId,
        title: target.issueId,
        url: '',
      };
      id = this.threads.forIssue(issue).id;
    } else id = this.threads.create({ title: target.new, roomId: target.room ?? null }).id;
    this.changed();
    return this.get(id)!;
  }

  crew(roomId: string): Thread {
    const had = this.threads.list().some((r) => r.crew && r.roomId === roomId);
    const id = this.threads.forCrew(roomId).id;
    if (!had) this.changed();
    return this.get(id)!;
  }

  setIssue(threadId: string, issue: IssueRef): Thread {
    const row = this.threads.setIssue(threadId, issue);
    this.changed();
    return this.get(row.id)!;
  }

  raise(agentId: string, threadId: string, payload: AskPayload): Ask {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    if (payload.kind === 'crew' && !thread.crew)
      throw new Error("A crew offer goes in its room's crew thread.");
    const key = JSON.stringify(payload);
    const same = this.asks
      .open()
      .find(
        (a) =>
          (a.agentId === agentId || payload.kind === 'crew') &&
          a.threadId === threadId &&
          JSON.stringify(strip(a)) === key,
      );
    const row = same ?? this.asks.add(agentId, threadId, payload);
    this.changed();
    return this.shown(row);
  }

  asked(messageId: string, askIds: readonly string[], again = false) {
    for (const askId of askIds)
      this.links.add({
        messageId,
        role: again ? 'updates' : 'asks',
        threadId: null,
        askId,
        under: null,
        part: null,
      });
    this.changed([messageId]);
  }

  place(messageId: string, placements: ReadonlyArray<{ threadId: string; part?: [number, number] }>) {
    for (const p of placements)
      this.links.add({
        messageId,
        role: 'in',
        threadId: p.threadId,
        askId: null,
        under: null,
        part: p.part ?? null,
      });
    this.changed([messageId]);
  }

  settle(messageId: string, askIds: readonly string[]) {
    for (const askId of askIds)
      this.links.add({ messageId, role: 'settles', threadId: null, askId, under: null, part: null });
    this.settled(askIds.flatMap((id) => this.asks.get(id) ?? []));
    this.changed([messageId]);
  }

  /** As the real service: a crew offer that settles is kept. */
  private settled(rows: readonly AskRow[]) {
    for (const row of rows)
      if (row.kind === 'crew' && row.resolvedAt === null && !row.kept)
        this.asks.update(row.id, { kind: 'crew', agentIds: row.agentIds, kept: true });
    this.asks.resolve(rows.map((r) => r.id));
  }

  fold(reportIds: readonly string[], under: string) {
    for (const messageId of reportIds)
      this.links.add({ messageId, role: 'details', threadId: null, askId: null, under, part: null });
    this.changed([...reportIds]);
  }

  settleMoot() {
    const moot = this.asks.open().filter((a) => !this.answering.has(a.id) && this.peers.settled(a));
    if (moot.length) this.settled(moot);
    if (moot.length) this.changed();
  }

  private openAsk(askId: string): AskRow {
    const row = this.asks.get(askId);
    if (!row) throw new Error(`No ask ${askId}.`);
    if (row.resolvedAt !== null) throw new Error('That has been answered already.');
    if (this.answering.has(askId)) throw new Error('An answer to that is on its way already.');
    return row;
  }

  /** Sends an answer, then closes the ask with it kept; while it's on its way, the ask is held (answering). */
  private async forward(row: AskRow, answer: string | string[], send: () => Promise<string[]>) {
    this.answering.add(row.id);
    this.changed();
    let linked: string[];
    try {
      linked = await send();
    } catch (err) {
      this.answering.delete(row.id);
      this.changed();
      throw err;
    }
    this.answering.delete(row.id);
    if (row.kind !== 'crew') this.asks.setAnswer(row.id, Array.isArray(answer) ? answer.join('\n') : answer);
    this.asks.resolve([row.id]);
    this.changed(linked);
  }

  async answer(askId: string, answer: string | string[]) {
    const row = this.openAsk(askId);
    if (row.kind === 'crew')
      throw new Error('An offer of agents to spare is archived or kept, not answered.');
    if (row.kind === 'notice') throw new Error('A notice is marked seen, not answered.');
    await this.forward(row, answer, async () => {
      if (!this.majordomos(row)) {
        await this.peers.toAgent(row, answer);
        return [];
      }
      const text = Array.isArray(answer) ? answer.join('\n') : answer;
      const m = await this.peers.toMajordomo(text, { threadId: row.threadId, answering: askId });
      this.messages.set(m.id, m);
      this.links.add({ messageId: m.id, role: 'answers', threadId: null, askId, under: null, part: null });
      return [m.id];
    });
  }

  async relay(askId: string, answer: string | string[], quoting: string) {
    const row = this.openAsk(askId);
    if (row.kind === 'crew' || this.majordomos(row)) throw new Error("That isn't an agent's to answer.");
    await this.forward(row, answer, async () => {
      await this.peers.toAgent(row, answer);
      this.links.add({ messageId: quoting, role: 'settles', threadId: null, askId, under: null, part: null });
      return [quoting];
    });
  }

  closePrompt(requestId: string) {
    const row = this.asks.open().find((a) => a.kind === 'permission' && a.requestId === requestId);
    if (!row) return;
    this.asks.resolve([row.id]);
    this.changed();
  }

  dismiss(askId: string) {
    const row = this.openAsk(askId);
    if (row.kind === 'permission' && this.peers.isLive(row))
      throw new Error('An open prompt needs an answer.');
    if (row.kind === 'crew') this.asks.update(askId, { kind: 'crew', agentIds: row.agentIds, kept: true });
    this.asks.resolve([askId]);
    this.changed();
  }

  withdraw(askId: string) {
    if (!this.asks.get(askId)) throw new Error(`No ask ${askId}.`);
    if (this.answering.has(askId)) throw new Error('An answer to that is on its way already.');
    if (this.asks.resolve([askId])) this.changed();
  }

  update(askId: string, payload: AskPayload): Ask {
    const row = this.openAsk(askId);
    if (payload.kind !== row.kind) throw new Error(`That ask is a ${row.kind}, not a ${payload.kind}.`);
    if ((payload.kind === 'crew' && payload.kept !== undefined) || answerOf(payload))
      throw new Error('An ask is answered or kept as it closes, not as it changes.');
    if (JSON.stringify(strip(row)) === JSON.stringify(payload)) return this.shown(row);
    this.asks.update(askId, payload);
    this.changed();
    return this.shown(this.asks.get(askId)!);
  }

  async reply(threadId: string, text: string) {
    const m = await this.peers.toMajordomo(text, { threadId });
    this.messages.set(m.id, m);
    this.links.add({ messageId: m.id, role: 'in', threadId, askId: null, under: null, part: null });
    this.changed([m.id]);
  }

  move(messageId: string, from: string, to: string) {
    this.links.removeIn(messageId, from);
    this.links.add({ messageId, role: 'in', threadId: to, askId: null, under: null, part: null });
    this.changed([messageId]);
  }

  dismissError(messageId: string) {
    this.peers.dismissError(messageId);
    this.changed();
  }

  roomRemoved() {
    this.changed();
  }

  /** As the real service. */
  neverWent(messageId: string) {
    const linked = this.links.of(messageId).length > 0;
    for (const askId of this.links.removeSettles(messageId)) {
      const row = this.asks.get(askId);
      if (
        !row ||
        row.resolvedAt === null ||
        answerOf(row) !== undefined ||
        this.links.forAsk(askId).some((l) => l.role === 'settles')
      )
        continue;
      if (row.kind === 'crew') this.asks.update(askId, { kind: 'crew', agentIds: row.agentIds });
      this.asks.reopen([askId]);
    }
    if (linked) this.changed([messageId]);
  }

  messageThreads(messageIds: readonly string[]): MessageThreads[] {
    return messageIds.flatMap((messageId) => {
      const links = this.links.of(messageId);
      if (!links.length) return [];
      const threadIds = new Set<string>();
      let role: MessageThreads['role'] = 'details';
      let under: string | null = null;
      const askIds: string[] = [];
      for (const l of links) {
        const threadId = l.threadId ?? (l.askId ? this.asks.get(l.askId)?.threadId : undefined);
        if (threadId) threadIds.add(threadId);
        if (l.askId) askIds.push(l.askId);
        if (l.role === 'details') under = l.under;
        else if (role === 'details' || RANK[l.role] > RANK[role]) role = l.role;
      }
      return [{ messageId, threadIds: [...threadIds], role, askIds, under }];
    });
  }

  onChange(listener: (messageIds: string[]) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** `messageIds`: those whose links changed. */
  private changed(messageIds: string[] = []) {
    for (const l of this.listeners) l(messageIds);
  }
}

/** An ask's payload, without what the row adds. */
function strip(row: AskRow): AskPayload {
  const { id: _id, agentId: _a, threadId: _t, createdAt: _c, resolvedAt: _r, ...payload } = row;
  return payload as AskPayload;
}
