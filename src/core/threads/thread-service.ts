// The threads service (ME-224): what waits, in which thread, worked out from
// the stored asks and links each time it's asked, never kept. Needs-you, the
// pills and the majordomo's list_threads all read it, so nothing waiting on the
// person can show in one place and be missing from another.

import { APP_SENDER, type ChatMessage, type IssueRef } from '../../shared/models';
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
  type ThreadSummary,
  type ThreadTarget,
  waitsOnPapa,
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

const link = (l: Omit<NewThreadLink, 'threadId' | 'askId' | 'under' | 'part'> & Partial<NewThreadLink>) =>
  ({ threadId: null, askId: null, under: null, part: null, ...l }) as NewThreadLink;

export class ThreadService implements IThreadService {
  private readonly listeners = new Set<(messageIds: string[]) => void>();
  /** Asks whose answer is on its way: a second answer meanwhile would go twice. */
  private readonly answering = new Set<string>();

  constructor(
    private readonly deps: {
      threads: IThreadRepo;
      asks: IAskRepo;
      links: IThreadLinkRepo;
      peers: ThreadPeers;
      /** A stored message (MessageRepo.get): the peers have no way to read one. */
      message: (id: string) => ChatMessage | undefined;
    },
  ) {}

  get(threadId: string): Thread | undefined {
    const row = this.deps.threads.get(threadId);
    if (!row) return undefined;
    const { peers } = this.deps;
    const issue = row.issueId ? (peers.issue(row.issueId) ?? null) : null;
    const crewOf = row.crew && row.roomId ? crewTitle(peers.roomName(row.roomId) ?? row.roomId) : null;
    return {
      id: row.id,
      issue,
      title: issue?.title ?? crewOf ?? row.title ?? row.issueId ?? '',
      roomId: row.issueId ? peers.roomOfIssue(row.issueId) : row.roomId,
      ...(row.crew ? { crew: true as const } : {}),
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
    const unsent = peers.unsent(row);
    if (unsent) ask.unsent = unsent;
    return ask;
  }

  openAsks(filter: AskFilter = {}): Ask[] {
    return this.deps.asks
      .open()
      .filter((a) => filter.agentId === undefined || a.agentId === filter.agentId)
      .filter((a) => filter.threadId === undefined || a.threadId === filter.threadId)
      .map((a) => this.shown(a))
      .filter((a) => filter.waitsOn === undefined || a.waitsOn === filter.waitsOn);
  }

  summaries(): ThreadSummary[] {
    const { threads, asks: askRepo, links: linkRepo } = this.deps;
    const open = new Map<string, Ask[]>();
    for (const a of this.openAsks()) open.set(a.threadId, [...(open.get(a.threadId) ?? []), a]);
    const out: ThreadSummary[] = [];
    for (const row of threads.list()) {
      const links = linkRepo.inThread(row.id);
      const all = askRepo.inThread(row.id);
      if (!links.length && !all.length) continue;
      const thread = this.get(row.id);
      if (!thread) continue;
      const lastAt = Math.max(
        row.createdAt,
        ...links.map((l) => l.at),
        ...all.flatMap((a) => (a.resolvedAt === null ? [a.createdAt] : [a.createdAt, a.resolvedAt])),
      );
      out.push({ thread, asks: open.get(row.id) ?? [], latest: this.latest(links), lastAt });
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  /** The thread's latest message from the majordomo, else the person's latest. Reports folded under one don't count. */
  private latest(links: ThreadLink[]): ThreadSummary['latest'] {
    const lead = this.deps.peers.leadId();
    let mine: ChatMessage | undefined;
    let theirs: ChatMessage | undefined;
    const later = (m: ChatMessage, than: ChatMessage | undefined) => !than || m.createdAt >= than.createdAt;
    const seen = new Set<string>();
    for (const l of links) {
      if (l.role === 'details' || seen.has(l.messageId)) continue;
      seen.add(l.messageId);
      const m = this.deps.message(l.messageId);
      if (!m) continue;
      if (m.body.type === 'assistant' && m.agentId === lead) {
        if (later(m, mine)) mine = m;
      } else if (m.body.type === 'user' && !m.body.from && later(m, theirs)) theirs = m;
    }
    const m = mine ?? theirs;
    if (!m || (m.body.type !== 'assistant' && m.body.type !== 'user')) return null;
    return { messageId: m.id, text: m.body.text, at: m.createdAt, from: mine ? 'majordomo' : 'person' };
  }

  waiting(): NeedsYouRow[] {
    const rows: NeedsYouRow[] = this.summaries()
      .filter(waitsOnPapa)
      .map((summary) => ({ kind: 'thread', summary }));
    const { peers } = this.deps;
    const error = peers.lastError();
    const lead = peers.leadId();
    if (error && lead) rows.unshift({ kind: 'error', error: { agentId: lead, ...error } });
    return rows;
  }

  history(threadId: string): ThreadHistory {
    const thread = this.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    const links = this.deps.links.inThread(threadId);
    const entries = new Map<string, ThreadEntry & { seq: number }>();
    for (const l of links) {
      if (l.role === 'details') continue;
      const message = this.deps.message(l.messageId);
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
      if (l.role === 'in' && l.threadId === threadId && l.part) e.part = l.part;
      entries.set(l.messageId, e);
    }
    const details = new Map<string, ChatMessage[]>();
    for (const l of links) {
      if (l.role !== 'details' || !l.under || !entries.has(l.under)) continue;
      const m = this.deps.message(l.messageId);
      if (m) details.set(l.under, [...(details.get(l.under) ?? []), m]);
    }
    const byTime = (a: ChatMessage, b: ChatMessage) => a.createdAt - b.createdAt;
    const all = [...entries.values()]
      .sort((a, b) => a.message.createdAt - b.message.createdAt || a.seq - b.seq)
      .map(({ seq: _seq, ...e }) => ({ ...e, details: (details.get(e.message.id) ?? []).sort(byTime) }));
    const asks = this.deps.asks.inThread(threadId).map((a) => this.shown(a));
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
      const had = threads.list().find((r) => r.issueId === target.issueId);
      if (had) return this.get(had.id)!;
      // Not known to the app yet (the majordomo named it from Linear): its title is its id until it is.
      const issue: IssueRef = peers.issue(target.issueId) ?? {
        id: target.issueId,
        title: target.issueId,
        url: '',
      };
      id = threads.forIssue(issue).id;
    } else id = threads.create({ title: target.new, roomId: target.room ?? null }).id;
    this.changed();
    return this.get(id)!;
  }

  crew(roomId: string): Thread {
    const { threads } = this.deps;
    const had = threads.list().some((r) => r.crew && r.roomId === roomId);
    const id = threads.forCrew(roomId).id;
    if (!had) this.changed();
    return this.get(id)!;
  }

  setIssue(threadId: string, issue: IssueRef): Thread {
    const row = this.deps.threads.setIssue(threadId, issue);
    this.changed();
    return this.get(row.id)!;
  }

  raise(agentId: string, threadId: string, payload: AskPayload): Ask {
    const thread = this.deps.threads.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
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
    this.changed();
    return this.shown(row);
  }

  asked(messageId: string, askIds: readonly string[], again = false) {
    for (const id of askIds) if (!this.deps.asks.get(id)) throw new Error(`No ask ${id}.`);
    for (const askId of askIds)
      this.deps.links.add(link({ messageId, role: again ? 'updates' : 'asks', askId }));
    if (askIds.length) this.changed([messageId]);
  }

  place(messageId: string, placements: ReadonlyArray<{ threadId: string; part?: [number, number] }>) {
    for (const p of placements)
      if (!this.deps.threads.get(p.threadId)) throw new Error(`No thread ${p.threadId}.`);
    for (const p of placements)
      this.deps.links.add(link({ messageId, role: 'in', threadId: p.threadId, part: p.part ?? null }));
    if (placements.length) this.changed([messageId]);
  }

  settle(messageId: string, askIds: readonly string[]) {
    for (const id of askIds) if (!this.deps.asks.get(id)) throw new Error(`No ask ${id}.`);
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
    if (moot.length && this.settled(moot) > 0) this.changed();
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
   * Sends it on while no other answer can, then closes it with the answer kept.
   * If sending throws, it stays open. `send` gives the messages it linked.
   */
  private async forward(row: AskRow, answer: string | string[], send: () => Promise<string[]>) {
    this.answering.add(row.id);
    // Needs-you and the thread hear at once that it's in hand, and again if it comes back.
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
    // Closed meanwhile (its prompt answered in its chat): the answer that went is still kept.
    if (isAnswered(row.kind)) this.deps.asks.setAnswer(row.id, asText(answer));
    this.deps.asks.resolve([row.id]);
    this.changed(linked);
  }

  async answer(askId: string, answer: string | string[]) {
    const row = this.openAsk(askId);
    if (row.kind === 'crew')
      throw new Error('An offer of agents to spare is archived or kept, not answered.');
    if (row.kind === 'notice') throw new Error('A notice is marked seen, not answered.');
    const { peers, links } = this.deps;
    await this.forward(row, answer, async () => {
      if (!this.isMajordomos(row)) {
        await peers.toAgent(row, answer);
        return [];
      }
      const m = await peers.toMajordomo(asText(answer), { threadId: row.threadId, answering: askId });
      links.add(link({ messageId: m.id, role: 'answers', askId, at: m.createdAt }));
      return [m.id];
    });
  }

  async relay(askId: string, answer: string | string[], quoting: string) {
    const row = this.openAsk(askId);
    if (row.kind === 'crew' || this.isMajordomos(row)) throw new Error("That isn't an agent's to answer.");
    await this.forward(row, answer, async () => {
      await this.deps.peers.toAgent(row, answer);
      this.deps.links.add(link({ messageId: quoting, role: 'settles', askId }));
      return [quoting];
    });
  }

  roomRemoved() {
    this.changed();
  }

  neverWent(messageId: string) {
    const { asks, links } = this.deps;
    const linked = links.of(messageId).length > 0;
    for (const askId of links.removeSettles(messageId)) {
      const row = asks.get(askId);
      // Closed some other way too (another message settled it, or it was answered): it stays closed.
      if (
        !row ||
        row.resolvedAt === null ||
        answerOf(row) !== undefined ||
        links.forAsk(askId).some((l) => l.role === 'settles')
      )
        continue;
      // Settling kept the crew offer for the person; with their words gone, they haven't chosen.
      if (row.kind === 'crew') asks.update(askId, { kind: 'crew', agentIds: row.agentIds });
      asks.reopen([askId]);
    }
    if (linked) this.changed([messageId]);
  }

  closePrompt(requestId: string) {
    const ids = this.deps.asks
      .open()
      .filter((a) => a.kind === 'permission' && a.requestId === requestId)
      .map((a) => a.id);
    if (ids.length && this.deps.asks.resolve(ids) > 0) this.changed();
  }

  dismiss(askId: string) {
    const row = this.openAsk(askId);
    if (row.kind === 'permission' && this.deps.peers.isLive(row))
      throw new Error('An open prompt needs an answer.');
    if (row.kind === 'crew')
      this.deps.asks.update(askId, { kind: 'crew', agentIds: row.agentIds, kept: true });
    this.deps.asks.resolve([askId]);
    this.changed();
  }

  withdraw(askId: string) {
    if (!this.deps.asks.get(askId)) throw new Error(`No ask ${askId}.`);
    // Else the answer on its way would be kept on an ask that was withdrawn.
    if (this.answering.has(askId)) throw new Error('An answer to that is on its way already.');
    if (this.deps.asks.resolve([askId]) > 0) this.changed();
  }

  update(askId: string, payload: AskPayload): Ask {
    const row = this.openAsk(askId);
    if (payload.kind !== row.kind) throw new Error(`That ask is a ${row.kind}, not a ${payload.kind}.`);
    if ((payload.kind === 'crew' && payload.kept !== undefined) || answerOf(payload))
      throw new Error('An ask is answered or kept as it closes, not as it changes.');
    if (canonical(payloadOf(row)) === canonical(payload)) return this.shown(row);
    this.deps.asks.update(askId, payload);
    this.changed();
    return this.shown(this.deps.asks.get(askId)!);
  }

  async reply(threadId: string, text: string) {
    if (!this.deps.threads.get(threadId)) throw new Error(`No thread ${threadId}.`);
    const m = await this.deps.peers.toMajordomo(text, { threadId });
    this.deps.links.add(link({ messageId: m.id, role: 'in', threadId, at: m.createdAt }));
    this.changed([m.id]);
  }

  move(messageId: string, from: string, to: string) {
    if (from === to) return;
    if (!this.deps.threads.get(to)) throw new Error(`No thread ${to}.`);
    const had = this.deps.links.of(messageId).find((l) => l.role === 'in' && l.threadId === from);
    if (!had) throw new Error(`That message isn't in thread ${from}.`);
    this.deps.links.removeIn(messageId, from);
    this.deps.links.add(link({ messageId, role: 'in', threadId: to, part: had.part, at: had.at }));
    this.changed([messageId]);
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

  onChange(listener: (messageIds: string[]) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** `messageIds`: the messages whose links this change added or removed. */
  private changed(messageIds: string[] = []) {
    for (const l of this.listeners) l(messageIds);
  }
}
