// The threads service (ME-224): what waits, in which thread, worked out from
// the stored asks and links each time it's asked, never kept. Needs-you, the
// pills and the majordomo's list_threads all read it, so nothing waiting on the
// person can show in one place and be missing from another.

import { APP_SENDER, issueKey, sameIssue, type ChatMessage, type IssueRef } from '../../shared/models';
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
  waitsOnPapa,
  waitingSince,
} from '../../shared/threads';
import type { AskFilter, IAskRepo, IThreadLinkRepo, IThreadRepo, IThreadService, ThreadPeers } from './types';

/** How a link ranks for a history entry's role: answers and settles over asks over in. */
const RANK: Record<ThreadEntry['role'], number> = { in: 0, updates: 1, asks: 2, settles: 3, answers: 4 };

const asText = (answer: string | string[]) => (Array.isArray(answer) ? answer.join('\n') : answer);

/** An ask's payload, without what the row adds, for telling two asks apart. */
function payloadOf(row: AskRow): AskPayload {
  const { id: _id, agentId: _a, threadId: _t, createdAt: _c, resolvedAt: _r, ...payload } = row;
  return payload as AskPayload;
}

/**
 * JSON with keys sorted and undefined left out: a payload read back from the
 * database has the same fields as the one raised, not always in the same order.
 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** What a thread's links give its summary: whether it has any, the newest one's time, and its latest message. */
interface Linked {
  any: boolean;
  at: number;
  latest: ThreadSummary['latest'];
}

const link = (l: Omit<NewThreadLink, 'threadId' | 'askId' | 'under' | 'part'> & Partial<NewThreadLink>) =>
  ({ threadId: null, askId: null, under: null, part: null, ...l }) as NewThreadLink;

export class ThreadService implements IThreadService {
  private readonly listeners = new Set<(messageIds: string[], threadIds: string[] | null) => void>();
  /** Asks whose answer is on its way: a second answer meanwhile would go twice. */
  private readonly answering = new Set<string>();
  /** The majordomo's error the last Needs-you rows showed (null: none; undefined: not worked out yet). */
  private errorShown: string | null | undefined;
  /**
   * Each thread's Linked, kept until its links change: worked out
   * afresh for every thread on every change, it read every message ever
   * placed. Links added anywhere are found by seq (catchUp); one removed or
   * moved forgets its threads where it's removed.
   */
  private readonly linked = new Map<string, Linked>();
  /** The seq of the last link `linked` knows of. */
  private linkedTo = 0;
  /** The majordomo `linked` was worked out for: its messages are the ones a summary shows. */
  private linkedLead: string | null | undefined;

  constructor(
    private readonly deps: {
      threads: IThreadRepo;
      asks: IAskRepo;
      links: IThreadLinkRepo;
      peers: ThreadPeers;
      /** Stored messages, in one read (MessageRepo.getMany): the peers have no way to read them. */
      messages: (ids: readonly string[]) => ChatMessage[];
    },
  ) {}

  /** These messages, in one read, in the order given: ones not stored are left out. */
  private read(ids: readonly string[]): ChatMessage[] {
    const byId = new Map(this.deps.messages(ids).map((m) => [m.id, m]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** The thread an id names now: the one it was merged into, if it was (IThreadRepo.get). */
  private row(threadId: string) {
    return this.deps.threads.get(threadId);
  }

  get(threadId: string): Thread | undefined {
    const row = this.row(threadId);
    return row && this.thread(row);
  }

  private thread(row: ThreadRow, issues = this.deps.peers.issues()): Thread {
    const { peers } = this.deps;
    const issue = row.issueId ? (issues.issue(row.issueId) ?? null) : null;
    const crewOf = row.crew && row.roomId ? crewTitle(peers.roomName(row.roomId) ?? row.roomId) : null;
    return {
      id: row.id,
      issue,
      title: issue?.title ?? crewOf ?? row.title ?? row.issueId ?? '',
      roomId: row.issueId ? issues.roomOf(row.issueId) : row.roomId,
      ...(row.crew ? { crew: true as const } : {}),
      ...(row.billClient ? { billClient: true as const } : {}),
      createdAt: row.createdAt,
    };
  }

  /** Whether the ask is the majordomo's side's: its own, or the app's (plans, queued work), which it hears the answer to. */
  private isMajordomos(row: AskRow): boolean {
    return row.agentId === this.deps.peers.leadId() || row.agentId === APP_SENDER;
  }

  /** An ask as shown: what it waits on, the message that last asked it, late and unsent, worked out now. */
  private shown(row: AskRow): Ask {
    const { links, peers } = this.deps;
    const asked = links.forAsk(row.id).filter((l) => l.role === 'asks' || l.role === 'updates');
    const fromAgent = row.kind !== 'crew' && !this.isMajordomos(row);
    // The majordomo's (or the app's) with the person's answer on its way to it: the majordomo has it now.
    const waitsOn =
      (fromAgent && !asked.length && !peers.onlyThePerson(row)) ||
      (!fromAgent && row.kind !== 'crew' && this.answering.has(row.id))
        ? 'majordomo'
        : 'papa';
    const ask: Ask = { ...row, waitsOn };
    const last = asked.at(-1);
    if (last) ask.messageId = last.messageId;
    if (row.kind === 'permission' && !peers.isLive(row)) ask.late = true;
    if (this.answering.has(row.id)) ask.inHand = true;
    const unsent = row.resolvedAt === null ? this.lostAnswer(row.id) : undefined;
    if (unsent) ask.unsent = unsent;
    return ask;
  }

  /**
   * The person's latest words to an ask, if they never went (an unsent note,
   * AgentManager.markUnsent or unsent): its form says so and puts them back in
   * its box. Words of theirs that went after them mean it's been dealt with.
   */
  private lostAnswer(askId: string): Ask['unsent'] {
    const said = this.read(
      this.deps.links
        .forAsk(askId)
        .filter((l) => l.role === 'answers' || l.role === 'settles')
        .map((l) => l.messageId),
    );
    const last = said.reduce<ChatMessage | undefined>(
      (a, m) => (!a || m.createdAt >= a.createdAt ? m : a),
      undefined,
    );
    if (last?.body.type !== 'note' || !last.body.unsent) return undefined;
    return { text: last.body.text, reason: last.body.unsent.reason, createdAt: last.createdAt };
  }

  /** Whether the message reached its agent: it's stored, and isn't a note that it never went. */
  private went(messageId: string): boolean {
    const [m] = this.read([messageId]);
    return !!m && !(m.body.type === 'note' && m.body.unsent);
  }

  openAsks(filter: AskFilter = {}): Ask[] {
    const threadId = filter.threadId && (this.row(filter.threadId)?.id ?? filter.threadId);
    return this.deps.asks
      .open()
      .filter((a) => filter.agentId === undefined || a.agentId === filter.agentId)
      .filter((a) => threadId === undefined || a.threadId === threadId)
      .map((a) => this.shown(a))
      .filter((a) => filter.waitsOn === undefined || a.waitsOn === filter.waitsOn);
  }

  summaries(): ThreadSummary[] {
    const { threads, asks } = this.deps;
    this.catchUp();
    const open = new Map<string, Ask[]>();
    for (const a of this.openAsks()) open.set(a.threadId, [...(open.get(a.threadId) ?? []), a]);
    const asked = asks.lastAt();
    const issues = this.deps.peers.issues();
    const out: ThreadSummary[] = [];
    for (const row of threads.list()) {
      const linked = this.linkedIn(row.id);
      const askedAt = asked.get(row.id);
      if (!linked.any && askedAt === undefined) continue;
      out.push({
        thread: this.thread(row, issues),
        asks: open.get(row.id) ?? [],
        latest: linked.latest,
        lastAt: Math.max(row.createdAt, linked.at, askedAt ?? -Infinity),
      });
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  /** The thread's Linked, worked out if its links changed since it last was. */
  private linkedIn(threadId: string): Linked {
    const had = this.linked.get(threadId);
    if (had) return had;
    const links = this.deps.links.inThread(threadId);
    const linked = {
      any: links.length > 0,
      at: links.reduce((at, l) => Math.max(at, l.at), -Infinity),
      latest: this.latest(links),
    };
    this.linked.set(threadId, linked);
    return linked;
  }

  /** Forgets the Linked of the threads that links added since it last looked are in, or all if the majordomo changed. */
  private catchUp() {
    const { links, peers } = this.deps;
    const lead = peers.leadId();
    if (lead !== this.linkedLead) {
      this.linked.clear();
      this.linkedLead = lead;
    }
    if (!this.linked.size) {
      this.linkedTo = links.lastSeq();
      return;
    }
    for (const l of links.since(this.linkedTo)) {
      this.forget(this.threadsOf(l));
      this.linkedTo = l.seq;
    }
  }

  /** Forgets these threads' Linked, or every thread's. */
  private forget(threadIds?: Iterable<string>) {
    if (!threadIds) return this.linked.clear();
    for (const id of threadIds) this.linked.delete(id);
  }

  /** The threads a link puts its message in: its own, its ask's, or, folded under one, that message's. */
  private threadsOf(l: ThreadLink): string[] {
    if (l.threadId) return [l.threadId];
    if (l.askId) {
      const threadId = this.deps.asks.get(l.askId)?.threadId;
      return threadId ? [threadId] : [];
    }
    return l.under ? this.threadsOfMessage(l.under) : [];
  }

  private threadsOfMessage(messageId: string): string[] {
    return [...new Set(this.deps.links.of(messageId).flatMap((l) => this.threadsOf(l)))];
  }

  /** The thread's latest message from the majordomo, else the person's latest. Reports folded under one don't count. */
  private latest(links: ThreadLink[]): ThreadSummary['latest'] {
    const lead = this.deps.peers.leadId();
    let mine: ChatMessage | undefined;
    let theirs: ChatMessage | undefined;
    const later = (m: ChatMessage, than: ChatMessage | undefined) => !than || m.createdAt >= than.createdAt;
    const ids = new Set(links.flatMap((l) => (l.role === 'details' ? [] : [l.messageId])));
    for (const m of this.read([...ids])) {
      if (m.body.type === 'assistant' && m.agentId === lead) {
        if (later(m, mine)) mine = m;
      } else if (m.body.type === 'user' && !m.body.from && later(m, theirs)) theirs = m;
    }
    const m = mine ?? theirs;
    if (!m || (m.body.type !== 'assistant' && m.body.type !== 'user')) return null;
    return { messageId: m.id, text: m.body.text, at: m.createdAt, from: mine ? 'majordomo' : 'person' };
  }

  /**
   * Oldest first, as a thread's history is, so what's new comes in at the bottom
   * (ME-204): each thread by since when it's waited on the person, the time its
   * row shows, so a newer message in it doesn't move it out of that order.
   */
  waiting(summaries = this.summaries()): NeedsYouRow[] {
    const rows: NeedsYouRow[] = summaries.filter(waitsOnPapa).map((summary) => ({ kind: 'thread', summary }));
    const { peers } = this.deps;
    const error = peers.lastError();
    const lead = peers.leadId();
    this.errorShown = (lead && error?.messageId) || null;
    if (error && lead) rows.push({ kind: 'error', error: { agentId: lead, ...error } });
    const at = (r: NeedsYouRow) => (r.kind === 'thread' ? (waitingSince(r.summary) ?? 0) : r.error.at);
    return rows.sort((a, b) => at(a) - at(b));
  }

  majordomoWrote() {
    const { peers } = this.deps;
    const now = (peers.leadId() && peers.lastError()?.messageId) || null;
    if (now !== this.errorShown) this.changed();
  }

  history(threadId: string): ThreadHistory {
    const thread = this.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    const links = this.deps.links.inThread(thread.id);
    const messages = new Map(this.read([...new Set(links.map((l) => l.messageId))]).map((m) => [m.id, m]));
    const entries = new Map<string, ThreadEntry & { seq: number }>();
    for (const l of links) {
      if (l.role === 'details') continue;
      const message = messages.get(l.messageId);
      if (!message) continue;
      const e = entries.get(l.messageId) ?? {
        message,
        role: l.role,
        askIds: [],
        part: null,
        details: [],
        seq: l.seq,
      };
      if (RANK[l.role] > RANK[e.role]) e.role = l.role;
      if (l.askId && !e.askIds.includes(l.askId)) e.askIds.push(l.askId);
      // A message is in a thread once; its `in` link carries the person's words about it.
      if (l.role === 'in' && l.threadId === thread.id && l.part) e.part = l.part;
      entries.set(l.messageId, e);
    }
    const details = new Map<string, ChatMessage[]>();
    for (const l of links) {
      if (l.role !== 'details' || !l.under || !entries.has(l.under)) continue;
      const m = messages.get(l.messageId);
      if (m) details.set(l.under, [...(details.get(l.under) ?? []), m]);
    }
    const byTime = (a: ChatMessage, b: ChatMessage) => a.createdAt - b.createdAt;
    const all = [...entries.values()]
      .sort((a, b) => a.message.createdAt - b.message.createdAt || a.seq - b.seq)
      .map(({ seq: _seq, ...e }) => ({ ...e, details: (details.get(e.message.id) ?? []).sort(byTime) }));
    const asks = this.deps.asks.inThread(thread.id).map((a) => this.shown(a));
    return { thread, entries: all, asks };
  }

  resolve(target: ThreadTarget): Thread {
    const { threads, peers } = this.deps;
    if ('id' in target) {
      const found = this.get(target.id);
      if (!found) throw new Error(`No thread ${target.id}.`);
      return found;
    }
    let id: string;
    if ('issueId' in target) {
      const had = threads.list().find((r) => sameIssue(r.issueId, target.issueId));
      if (had) return this.get(had.id)!;
      // Not known to the app yet (the majordomo named it from Linear): its title is its id until it is.
      const key = issueKey(target.issueId);
      const issue: IssueRef = peers.issues().issue(key) ?? { id: key, title: key, url: '' };
      id = threads.forIssue(issue).id;
    } else id = threads.create({ title: target.new, roomId: target.room ?? null }).id;
    this.changed([], [id]);
    return this.get(id)!;
  }

  crew(roomId: string): Thread {
    const { threads } = this.deps;
    const had = threads.list().some((r) => r.crew && r.roomId === roomId);
    const id = threads.forCrew(roomId).id;
    if (!had) this.changed([], [id]);
    return this.get(id)!;
  }

  setIssue(threadId: string, issue: IssueRef): Thread {
    const was = this.row(threadId);
    if (!was) throw new Error(`There's no thread ${threadId}.`);
    const row = this.deps.threads.setIssue(was.id, issue);
    if (row.id !== was.id) {
      this.deps.peers.merged();
      // Its links and asks moved into the issue's thread.
      this.forget([was.id, row.id]);
    }
    this.changed([], [was.id, row.id]);
    return this.get(row.id)!;
  }

  billClient(threadId: string, on: boolean): Thread {
    const row = this.row(threadId);
    if (!row) throw new Error(`No thread ${threadId}.`);
    if (row.issueId) throw new Error(`Thread ${threadId} is about ${row.issueId}: its time is the issue's.`);
    this.deps.threads.setBillClient(row.id, on);
    this.changed([], [row.id]);
    return this.get(row.id)!;
  }

  raise(agentId: string, inThread: string, payload: AskPayload): Ask {
    const thread = this.row(inThread);
    if (!thread) throw new Error(`No thread ${inThread}.`);
    const threadId = thread.id;
    // One place per room for its crew offers, so a narrowed or repeated offer is never a second card elsewhere.
    if (payload.kind === 'crew' && !thread.crew)
      throw new Error("A crew offer goes in its room's crew thread.");
    const key = canonical(payload);
    const same = this.deps.asks.open().find(
      (a) =>
        // A room's crew offer is one card whoever raised it.
        (a.agentId === agentId || payload.kind === 'crew') &&
        a.threadId === threadId &&
        canonical(payloadOf(a)) === key,
    );
    if (same) return this.shown(same);
    const row = this.deps.asks.add(agentId, threadId, payload);
    this.changed([], [threadId]);
    return this.shown(row);
  }

  asked(messageId: string, askIds: readonly string[], again = false) {
    for (const id of askIds) if (!this.deps.asks.get(id)) throw new Error(`No ask ${id}.`);
    for (const askId of askIds)
      this.deps.links.add(link({ messageId, role: again ? 'updates' : 'asks', askId }));
    if (askIds.length) this.changed([messageId]);
  }

  place(messageId: string, placements: ReadonlyArray<{ threadId: string; part?: [number, number] }>) {
    const ids = placements.map((p) => {
      const thread = this.row(p.threadId);
      if (!thread) throw new Error(`No thread ${p.threadId}.`);
      return thread.id;
    });
    placements.forEach((p, i) =>
      this.deps.links.add(link({ messageId, role: 'in', threadId: ids[i]!, part: p.part ?? null })),
    );
    if (placements.length) this.changed([messageId]);
  }

  settle(messageId: string, askIds: readonly string[]) {
    for (const id of askIds) if (!this.deps.asks.get(id)) throw new Error(`No ask ${id}.`);
    // Else the person's answer on its way would close an ask that other words already settled.
    for (const id of askIds)
      if (this.answering.has(id)) throw new Error(`The person's answer to ${id} is on its way already.`);
    for (const askId of askIds) this.deps.links.add(link({ messageId, role: 'settles', askId }));
    this.settled(askIds.map((id) => this.deps.asks.get(id)!));
    if (askIds.length) this.changed([messageId]);
  }

  /**
   * Closes asks that settled. A crew offer closed this way is kept, as if the
   * person had kept it: else the next review would offer the same agents again.
   */
  private settled(rows: readonly AskRow[]): number {
    for (const row of rows)
      if (row.kind === 'crew' && row.resolvedAt === null && !row.kept)
        this.deps.asks.update(row.id, { kind: 'crew', agentIds: row.agentIds, kept: true });
    return this.deps.asks.resolve(rows.map((r) => r.id));
  }

  fold(reportIds: readonly string[], under: string) {
    for (const messageId of reportIds) this.deps.links.add(link({ messageId, role: 'details', under }));
    if (reportIds.length) this.changed([...reportIds]);
  }

  settleMoot() {
    const { asks, peers } = this.deps;
    const moot = asks.open().filter((a) => !this.answering.has(a.id) && peers.settled(a));
    if (moot.length && this.settled(moot) > 0)
      this.changed(
        [],
        moot.map((a) => a.threadId),
      );
  }

  /** An open ask no answer is on its way to; throws otherwise. */
  private openAsk(askId: string): AskRow {
    const row = this.deps.asks.get(askId);
    if (!row) throw new Error(`No ask ${askId}.`);
    if (row.resolvedAt !== null) throw new Error('That has been answered already.');
    if (this.answering.has(askId)) throw new Error('An answer to that is on its way already.');
    return row;
  }

  /**
   * An open ask an answer can still go to. One that went moot before the sweep
   * saw it (a tool prompt gone, its agent archived) is closed now: sent on, it
   * would reach an agent that has no such prompt, or isn't there. A question
   * the person's words settle is still theirs to answer: their answer is such words.
   */
  private answerable(askId: string): AskRow {
    const row = this.openAsk(askId);
    if (!(row.kind === 'question' && row.settle) && this.deps.peers.settled(row)) {
      this.settled([row]);
      this.changed([], [row.threadId]);
      throw new Error('That has closed: there is nothing left to answer.');
    }
    return row;
  }

  /**
   * Sends it on while no other answer can, then closes it with the answer kept.
   * If sending throws, it stays open. `send` gives the messages it linked, or
   * null if the person took the answer back (it stays open, and nothing failed).
   */
  private async forward(row: AskRow, answer: string | string[], send: () => Promise<string[] | null>) {
    const at = [row.threadId];
    this.answering.add(row.id);
    // Needs-you and the thread hear at once that it's in hand, and again if it comes back.
    this.changed([], at);
    let linked: string[] | null;
    try {
      linked = await send();
    } catch (err) {
      this.answering.delete(row.id);
      this.changed([], at);
      throw err;
    }
    this.answering.delete(row.id);
    if (!linked) return this.changed([], at);
    // Closed meanwhile (its prompt answered in its chat): the answer that went is still kept.
    if (isAnswered(row.kind)) this.deps.asks.setAnswer(row.id, asText(answer));
    this.deps.asks.resolve([row.id]);
    this.changed(linked, at);
  }

  async answer(askId: string, answer: string | string[]) {
    const row = this.answerable(askId);
    if (row.kind === 'crew')
      throw new Error('An offer of agents to spare is archived or kept, not answered.');
    if (row.kind === 'notice') throw new Error('A notice is marked seen, not answered.');
    const { peers } = this.deps;
    await this.forward(row, answer, async () => {
      // A live prompt is answered on the prompt, the majordomo's own too: as a message, its answer
      // would wait in the queue behind the very turn that waits on it, and neither would ever go.
      // Its late one (the prompt closed) goes as a message, held till it went like any other.
      if ((row.kind === 'permission' && peers.isLive(row)) || !this.isMajordomos(row)) {
        await peers.toAgent(row, answer);
        return [];
      }
      // Linked to the ask as it's saved (peers.toMajordomo). In hand until it went, so it isn't
      // answered twice while it waits behind the majordomo's reply.
      const { went } = await peers.toMajordomo(asText(answer), { threadId: row.threadId, answering: askId });
      const m = await went;
      return m && [m.id];
    });
  }

  async relay(askId: string, answer: string | string[], quoting: string) {
    const row = this.answerable(askId);
    if (row.kind === 'crew' || this.isMajordomos(row)) throw new Error("That isn't an agent's to answer.");
    await this.forward(row, answer, async () => {
      await this.deps.peers.toAgent(row, answer);
      this.deps.links.add(link({ messageId: quoting, role: 'settles', askId }));
      return [quoting];
    });
  }

  roomRemoved() {
    // Its messages, their links and its crew thread went with it.
    this.forget();
    this.changed([], null);
  }

  neverWent(messageId: string) {
    const { asks, links } = this.deps;
    const own = links.of(messageId);
    // Where it was, before what it settled is taken back: its words there are a note now.
    const were = this.threadsOfMessage(messageId);
    this.forget(were);
    // Its answer links stay: they're how the ask's form finds the words to put back (lostAnswer).
    const answered = new Set(own.flatMap((l) => (l.role === 'answers' && l.askId ? [l.askId] : [])));
    for (const askId of new Set([...links.removeSettles(messageId), ...answered])) {
      const row = asks.get(askId);
      if (!row || row.resolvedAt === null) continue;
      // Closed some other way too: it stays closed. Another message settled it (one that never
      // went has no settles left), another answer of theirs went, or it was answered where no
      // message is kept (a relay, say).
      const others = links.forAsk(askId).filter((l) => l.messageId !== messageId);
      if (others.some((l) => l.role === 'settles' || (l.role === 'answers' && this.went(l.messageId))))
        continue;
      if (answered.has(askId)) asks.setAnswer(askId, null);
      else if (answerOf(row) !== undefined) continue;
      // Settling kept the crew offer for the person; with their words gone, they haven't chosen.
      if (row.kind === 'crew') asks.update(askId, { kind: 'crew', agentIds: row.agentIds });
      asks.reopen([askId]);
    }
    if (own.length) this.changed([messageId], were);
  }

  promptCut(requestId: string) {
    this.settleMoot();
    const late = this.deps.asks.open().filter((a) => a.kind === 'permission' && a.requestId === requestId);
    if (late.length)
      this.changed(
        [],
        late.map((a) => a.threadId),
      );
  }

  closePrompt(requestId: string) {
    const closing = this.deps.asks.open().filter((a) => a.kind === 'permission' && a.requestId === requestId);
    if (closing.length && this.deps.asks.resolve(closing.map((a) => a.id)) > 0)
      this.changed(
        [],
        closing.map((a) => a.threadId),
      );
  }

  dismiss(askId: string) {
    const row = this.openAsk(askId);
    if (row.kind === 'permission' && this.deps.peers.isLive(row))
      throw new Error('An open prompt needs an answer.');
    if (row.kind === 'crew')
      this.deps.asks.update(askId, { kind: 'crew', agentIds: row.agentIds, kept: true });
    this.deps.asks.resolve([askId]);
    this.changed([], [row.threadId]);
  }

  withdraw(askId: string) {
    const row = this.deps.asks.get(askId);
    if (!row) throw new Error(`No ask ${askId}.`);
    // Else the answer on its way would be kept on an ask that was withdrawn.
    if (this.answering.has(askId)) throw new Error('An answer to that is on its way already.');
    if (this.deps.asks.resolve([askId]) > 0) this.changed([], [row.threadId]);
  }

  update(askId: string, payload: AskPayload): Ask {
    const row = this.openAsk(askId);
    if (payload.kind !== row.kind) throw new Error(`That ask is a ${row.kind}, not a ${payload.kind}.`);
    if ((payload.kind === 'crew' && payload.kept !== undefined) || answerOf(payload))
      throw new Error('An ask is answered or kept as it closes, not as it changes.');
    if (canonical(payloadOf(row)) === canonical(payload)) return this.shown(row);
    this.deps.asks.update(askId, payload);
    this.changed([], [row.threadId]);
    return this.shown(this.deps.asks.get(askId)!);
  }

  async reply(threadId: string, text: string) {
    const thread = this.row(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    // Linked in the thread as it's saved (peers.toMajordomo). Done once it's queued, as the person's
    // words typed to the majordomo are: it shows in its queue, and in the thread's, till it goes.
    const { went } = await this.deps.peers.toMajordomo(text, { threadId: thread.id });
    // Lost, its words are kept as a note that it never went, which the thread shows.
    void went.then(
      (m) => m && this.changed([m.id]),
      () => this.changed([], [thread.id]),
    );
  }

  move(messageId: string, fromId: string, toId: string) {
    const to = this.row(toId)?.id;
    if (!to) throw new Error(`No thread ${toId}.`);
    const from = this.row(fromId)?.id ?? fromId;
    if (from === to) return;
    const had = this.deps.links.of(messageId).find((l) => l.role === 'in' && l.threadId === from);
    if (!had) throw new Error(`That message isn't in thread ${from}.`);
    this.deps.links.removeIn(messageId, from);
    this.forget([from]);
    this.deps.links.add(link({ messageId, role: 'in', threadId: to, part: had.part, at: had.at }));
    this.changed([messageId], [from]);
  }

  dismissError(messageId: string) {
    this.deps.peers.dismissError(messageId);
    this.changed();
  }

  messageThreads(messageIds: readonly string[]): MessageThreads[] {
    const { links, asks } = this.deps;
    return [...new Set(messageIds)].flatMap((messageId) => {
      const own = links.of(messageId);
      if (!own.length) return [];
      const threadIds: string[] = [];
      const askIds: string[] = [];
      let role: MessageThreads['role'] = 'details';
      let under: string | null = null;
      for (const l of own) {
        const threadId = l.threadId ?? (l.askId ? asks.get(l.askId)?.threadId : undefined);
        if (threadId && !threadIds.includes(threadId)) threadIds.push(threadId);
        if (l.askId && !askIds.includes(l.askId)) askIds.push(l.askId);
        if (l.role === 'details') under = l.under;
        else if (role === 'details' || RANK[l.role] > RANK[role]) role = l.role;
      }
      return [{ messageId, threadIds, role, askIds, under }];
    });
  }

  onChange(listener: (messageIds: string[], threadIds: string[] | null) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * `messageIds`: the messages whose links this change added or removed;
   * `threadIds`: the threads it changed besides those messages' (null: any may have).
   */
  private changed(messageIds: string[] = [], threadIds: Iterable<string> | null = []) {
    if (!this.listeners.size) return;
    // A thread merged away by its old id too: the window may show it by that.
    const changed = threadIds && [
      ...new Set(
        [...threadIds, ...messageIds.flatMap((id) => this.threadsOfMessage(id))].flatMap((id) => [
          id,
          this.row(id)?.id ?? id,
        ]),
      ),
    ];
    for (const l of this.listeners) l(messageIds, changed);
  }
}
