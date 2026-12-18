// In-memory stand-ins for the threads repos (src/core/threads/types.ts), the
// peers the threads service calls, and the real threads service over them, for
// the majordomo's tools and the window to run on. The repos keep the real
// (SQLite) ones' rules: issue ids in one form, a merge that moves asks and
// links, and payloads as JSON keeps them. thread-service.test runs the
// service's contract over both, so a difference shows there.

import { ThreadService } from '../../src/core/threads/thread-service';
import type { IAskRepo, IThreadLinkRepo, IThreadRepo, ThreadPeers } from '../../src/core/threads/types';
import { issueKey, sameIssue, type ChatMessage, type IssueRef } from '../../src/shared/models';
import {
  isAnswered,
  type AskPayload,
  type AskRow,
  type NewThreadLink,
  type ThreadLink,
  type ThreadRow,
} from '../../src/shared/threads';

/** As a payload comes back from JSON: undefined fields gone. */
const stored = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A clock tests move by hand: each read is a millisecond on. */
export function fakeClock(start = 1_000) {
  let t = start;
  return () => t++;
}

export class FakeThreadRepo implements IThreadRepo {
  readonly rows: ThreadRow[] = [];
  readonly issues = new Map<string, IssueRef>();
  /** The threads merged away (setIssue), by their id: what each went into. */
  readonly merges = new Map<string, string>();
  private next = 1;
  constructor(
    private readonly now: () => number = fakeClock(),
    /** What a merge moves (ThreadRepo.setIssue): without them, there's nothing to move. */
    private readonly moves: { asks?: FakeAskRepo; links?: FakeThreadLinkRepo } = {},
  ) {}

  get(id: string) {
    const now = this.merges.get(id) ?? id;
    return this.rows.find((r) => r.id === now);
  }
  forIssue(issue: IssueRef) {
    issue = { ...issue, id: issueKey(issue.id) };
    this.issues.set(issue.id, issue);
    return (
      this.rows.find((r) => r.issueId === issue.id) ??
      this.push({ issueId: issue.id, title: null, roomId: null, crew: false, billClient: false })
    );
  }
  create(input: { title: string; roomId: string | null }) {
    return this.push({
      issueId: null,
      title: input.title,
      roomId: input.roomId,
      crew: false,
      billClient: false,
    });
  }
  forCrew(roomId: string) {
    return (
      this.rows.find((r) => r.crew && r.roomId === roomId) ??
      this.push({ issueId: null, title: null, roomId, crew: true, billClient: false })
    );
  }
  setIssue(threadId: string, issue: IssueRef) {
    issue = { ...issue, id: issueKey(issue.id) };
    const row = this.get(threadId);
    if (!row) throw new Error(`There's no thread ${threadId}.`);
    if (row.crew) throw new Error(`Thread ${threadId} is a room's crew thread, so it's about no issue.`);
    if (sameIssue(row.issueId, issue.id)) return row;
    if (row.issueId) throw new Error(`Thread ${threadId} is about ${row.issueId} already.`);
    this.issues.set(issue.id, issue);
    const into = this.rows.find((r) => r.issueId === issue.id);
    if (!into) return Object.assign(row, { issueId: issue.id, title: null, roomId: null });
    const { asks, links } = this.moves;
    for (const a of asks?.rows ?? []) if (a.threadId === threadId) a.threadId = into.id;
    // A message in both stays in it once.
    for (const l of [...(links?.rows ?? [])])
      if (l.threadId === threadId) {
        const moved = { ...l, threadId: into.id };
        if (links!.rows.some((x) => x !== l && sameLink(x, moved)))
          links!.rows.splice(links!.rows.indexOf(l), 1);
        else l.threadId = into.id;
      }
    into.createdAt = Math.min(into.createdAt, row.createdAt);
    this.merges.set(row.id, into.id);
    this.rows.splice(this.rows.indexOf(row), 1);
    return into;
  }
  setBillClient(threadId: string, on: boolean) {
    const row = this.get(threadId);
    if (row) row.billClient = on;
  }
  list() {
    return [...this.rows].sort((a, b) => a.createdAt - b.createdAt);
  }
  private push(r: Omit<ThreadRow, 'id' | 'createdAt'>): ThreadRow {
    const row = { ...r, id: `thread-${this.next++}`, createdAt: this.now() };
    this.rows.push(row);
    return row;
  }
}

/** The same link (ThreadLinkRepo.add's key): message, role and target, not its part. */
const sameLink = (a: NewThreadLink, b: NewThreadLink) =>
  a.messageId === b.messageId &&
  a.role === b.role &&
  a.threadId === b.threadId &&
  a.askId === b.askId &&
  a.under === b.under;

export class FakeAskRepo implements IAskRepo {
  readonly rows: AskRow[] = [];
  private next = 1;
  constructor(private readonly now: () => number = fakeClock()) {}

  add(agentId: string, threadId: string, payload: AskPayload, id = `ask-${this.next++}`) {
    const row = {
      ...stored(payload),
      id,
      agentId,
      threadId,
      createdAt: this.now(),
      resolvedAt: null,
    } as AskRow;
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
    this.rows[i] = { ...stored(payload), id, agentId, threadId, createdAt, resolvedAt } as AskRow;
  }
  setAnswer(id: string, answer: string | null) {
    const row = this.get(id) as (AskRow & { answer?: string }) | undefined;
    if (!row || !isAnswered(row.kind)) return;
    if (answer === null) delete row.answer;
    else row.answer = answer;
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
  lastAt() {
    const at = new Map<string, number>();
    for (const r of this.rows)
      at.set(r.threadId, Math.max(at.get(r.threadId) ?? -Infinity, r.createdAt, r.resolvedAt ?? 0));
    return at;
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
    const same = this.rows.find((l) => sameLink(l, link));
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
  since(seq: number) {
    return this.rows.filter((l) => l.seq > seq).sort((a, b) => a.seq - b.seq);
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
    issues: () => ({ issue: () => undefined, roomOf: () => null }),
    roomName: () => undefined,
    isLive: (ask) => ask.kind === 'permission',
    onlyThePerson: (ask) => ask.kind === 'permission' && Boolean(ask.plan || ask.personOnly),
    settled: () => false,
    toAgent: async (ask, answer) => {
      sent.toAgent.push({ ask, answer });
    },
    toMajordomo: async (text, to) => {
      sent.toMajordomo.push({ text, ...to });
      const m = {
        id: `sent-${++n}`,
        agentId: 'lead',
        role: 'user',
        body: { type: 'user', text },
        createdAt: 1_000_000 + n,
      } as ChatMessage;
      return { went: Promise.resolve(m) };
    },
    lastError: () => null,
    dismissError: () => undefined,
    merged: () => undefined,
    ...over,
  };
  return { peers, sent };
}

/** The threads service as the app makes it, with what it runs over, for tests to read and set. */
export type TestThreads = ThreadService & {
  threads: IThreadRepo;
  asks: IAskRepo;
  links: IThreadLinkRepo;
  peers: ThreadPeers;
  /** The chats, as far as the service reads them: what was sent to the majordomo, and any a test adds. */
  messages: Map<string, ChatMessage>;
};

/**
 * The real threads service, over the fake repos unless given the real ones.
 * What goes to the majordomo is kept and linked as its chat would
 * (AgentManager.addMessage). Setting one of `peers` changes what it does.
 */
export function testThreads(
  peers: ThreadPeers = fakeThreadPeers().peers,
  repos?: {
    threads: IThreadRepo;
    asks: IAskRepo;
    links: IThreadLinkRepo;
    messages?: (ids: readonly string[]) => ChatMessage[];
  },
): TestThreads {
  const now = fakeClock();
  const asks = repos?.asks ?? new FakeAskRepo(now);
  const links = repos?.links ?? new FakeThreadLinkRepo(asks, now);
  const threads =
    repos?.threads ??
    new FakeThreadRepo(now, { asks: asks as FakeAskRepo, links: links as FakeThreadLinkRepo });
  const messages = new Map<string, ChatMessage>();
  const send = peers.toMajordomo;
  peers.toMajordomo = async (text, to) => {
    const { went } = await send(text, to);
    const saved = went.then((m) => {
      if (!m) return m;
      messages.set(m.id, m);
      links.add(
        to.answering
          ? { messageId: m.id, role: 'answers', threadId: null, askId: to.answering, under: null, part: null }
          : { messageId: m.id, role: 'in', threadId: to.threadId, askId: null, under: null, part: null },
      );
      return m;
    });
    return { went: saved };
  };
  const svc = new ThreadService({
    threads,
    asks,
    links,
    peers,
    messages: (ids) => {
      const kept = ids.flatMap((id) => messages.get(id) ?? []);
      const rest = ids.filter((id) => !messages.has(id));
      return [...kept, ...(rest.length && repos?.messages ? repos.messages(rest) : [])];
    },
  });
  return Object.assign(svc, { threads, asks, links, peers, messages });
}
