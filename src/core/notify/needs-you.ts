// Needs-you (BUILD_SPEC phase 4): everything waiting on the person, in one
// list backed by the `needs_you` table. Items come from the agents' events:
// permission prompts, the majordomo's questions, errors and finished turns.
// New items raise a notification, except during do-not-disturb hours, when
// they wait silently and one summary follows when the hours end.
//
// Queued work: one "queued" item per room whose queue's head could start now
// (its room and its engine both have space), kept in step by syncQueued. It
// only asks: nothing in a queue starts without the person.
//
// Kept quiet on purpose: no "finished" item for an agent the person is looking
// at, and none (nor errors) for work the majordomo handed out: it hears about
// those itself and reports back.

import type { AgentManager } from '../agents/agent-manager';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';
import type { AppEvent } from '../../shared/ipc';
import type { ReadyQueue } from '../lead/lead-service';
import type { DoNotDisturb, IssueRef, NeedsYouItem, NeedsYouPayload } from '../../shared/models';
import { inDoNotDisturb } from '../../shared/settings';
import { plainText } from './plain-text';

/** What a question gets when its turn ends unanswered. */
const NO_ANSWER = "The person didn't answer before the turn ended.";

/** A notification to show. Clicking it should open `agentId`, if set. */
export interface Notice {
  title: string;
  body: string;
  agentId?: string;
}

/** Text on one line, cut to `n` characters (error messages: they aren't Markdown). */
const oneLine = (t: string, n: number) => cut(t.replace(/\s+/g, ' '), n);

/** Shortens stored text, keeping its lines and Markdown (the panel shows it formatted). */
const cut = (t: string, n: number) => {
  const s = t.trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

export class NeedsYouService {
  private viewing: { agentId: string | null; focused: boolean } = { agentId: null, focused: false };
  private answers = new Map<string, (answer: string) => void>();
  /** Notifications held back during do-not-disturb. */
  private held = 0;
  /** Agents whose reply under way compares plans, with what for. */
  private comparing = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Rooms whose "queued" item the person put off (Later), with the work it was for. */
  private later = new Map<string, string>();
  /** Rooms whose queued work the person was notified about while it's had space. */
  private notified = new Map<string, string>();

  constructor(
    private readonly deps: {
      repos: Repos;
      hub: EventHub;
      agents: AgentManager;
      notify: (notice: Notice) => void;
      /** Do-not-disturb hours, from the person's settings. */
      dnd: () => DoNotDisturb;
      now?: () => Date;
    },
  ) {
    // Nothing is live after a restart: open prompts and questions can't be answered any more.
    const stale = deps.repos.needsYou.open().filter((i) => i.kind === 'permission' || i.kind === 'question');
    deps.repos.needsYou.resolve(stale.map((i) => i.id));
    deps.hub.subscribe((e) => this.handle(e));
    // A reply that ended without a turn_end event (its session crashed or stopped)
    // wasn't the comparison either: don't let a later reply pass for it.
    deps.agents.onTurnEnd((agentId) => this.comparing.delete(agentId));
    this.timer = setInterval(() => this.flushHeld(), 60_000);
    this.timer.unref?.();
  }

  list(): NeedsYouItem[] {
    return this.deps.repos.needsYou.open();
  }

  /** The person is looking at this agent (or none): its finished/error items are seen. */
  setViewing(agentId: string | null, focused: boolean): void {
    this.viewing = { agentId, focused };
    if (agentId && focused) this.seen(agentId);
  }

  /** Clears a finished, error, plans, tidy or queued item. Prompts and questions need an answer instead. */
  dismiss(id: string): void {
    const item = this.deps.repos.needsYou.get(id);
    if (!item || item.resolvedAt) return;
    if (item.kind === 'permission' || item.kind === 'question') {
      throw new Error('That needs an answer, not a dismissal.');
    }
    if (item.kind === 'queued') this.later.set(item.roomId, item.queuedId);
    this.resolve([id]);
  }

  /**
   * Keeps one "queued" item per room with queued work that would start now,
   * and closes the rest. The person is notified (and the majordomo's chat
   * noted) once per queued work while its room has space: the item closing and
   * opening again as its engine fills and frees stays quiet. Later holds it
   * back until the room fills up or other work comes first.
   */
  syncQueued(ready: ReadyQueue[], fullRooms: string[]): void {
    const lead = this.deps.agents.lead();
    for (const roomId of fullRooms) {
      this.later.delete(roomId);
      this.notified.delete(roomId);
    }
    for (const r of ready)
      if (this.later.has(r.roomId) && this.later.get(r.roomId) !== r.queuedId) this.later.delete(r.roomId);
    const open = this.list().filter(
      (i): i is Extract<NeedsYouItem, { kind: 'queued' }> => i.kind === 'queued',
    );
    const stale = open.filter((i) => {
      const r = ready.find((x) => x.roomId === i.roomId);
      return !r || r.queuedId !== i.queuedId || this.later.has(i.roomId);
    });
    this.resolve(stale.map((i) => i.id));
    if (!lead) return;
    for (const r of ready) {
      if (this.later.has(r.roomId)) continue;
      if (open.some((i) => i.roomId === r.roomId && i.queuedId === r.queuedId && !stale.includes(i)))
        continue;
      const first = this.notified.get(r.roomId) !== r.queuedId;
      this.notified.set(r.roomId, r.queuedId);
      this.add(
        lead.id,
        { kind: 'queued', roomId: r.roomId, queuedId: r.queuedId, issue: r.issue, task: r.task },
        first,
      );
      if (first) {
        this.deps.agents.note(
          lead.id,
          `${r.roomName} has space for its queued work on ${r.issue.id}. The person can start it from Needs you; don't start it unless they ask.`,
        );
      }
    }
  }

  /** Asks the person a question for an agent; resolves with their answer. */
  ask(agentId: string, question: string, options?: string[]): Promise<string> {
    const item = this.add(agentId, {
      kind: 'question',
      question,
      options: options?.length ? options : undefined,
    });
    return new Promise((resolve) => this.answers.set(item.id, resolve));
  }

  answer(id: string, answer: string): void {
    const resolve = this.answers.get(id);
    const item = this.deps.repos.needsYou.get(id);
    if (!resolve || !item || item.resolvedAt) throw new Error('That question is no longer open.');
    this.answers.delete(id);
    this.resolve([id]);
    resolve(answer);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private handle(e: AppEvent): void {
    // Hours that ended early (or were turned off): the summary of what was held goes now.
    if (e.type === 'settings-changed') {
      if (e.key === 'notify.dnd') this.flushHeld();
      return;
    }
    if (e.type === 'permission-resolved') {
      this.resolve(
        this.openFor(e.agentId, 'permission')
          .filter((i) => i.requestId === e.requestId)
          .map((i) => i.id),
      );
      return;
    }
    // Writing to the majordomo answers plans it's waiting on (to choose one, or ask
    // more); not a message written before they were shown that waited in its queue.
    if (e.type === 'message' && e.message.body.type === 'user' && !e.message.body.from) {
      const written = e.message.body.queuedAt ?? e.message.createdAt;
      this.resolve(
        this.openFor(e.message.agentId, 'plans')
          .filter((i) => written >= i.createdAt)
          .map((i) => i.id),
      );
      return;
    }
    if (e.type !== 'agent-event') return;
    const { agentId, event } = e;
    switch (event.kind) {
      case 'permission_request':
        this.add(agentId, {
          kind: 'permission',
          requestId: event.requestId,
          tool: event.tool,
          input: event.input,
          ...(event.title ? { title: event.title } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.plan ? { plan: true } : {}),
        });
        break;
      case 'error':
        this.turnProblem(agentId, event.message);
        break;
      case 'status':
        // The session ended (stopped, crashed): so did any question it was waiting on.
        if (event.status === 'stopped' || event.status === 'error') this.dropQuestions(agentId);
        break;
      case 'turn_end': {
        // A question can't outlive the turn that asked it.
        this.dropQuestions(agentId);
        const plans = this.comparing.get(agentId);
        this.comparing.delete(agentId);
        if (event.result === 'error')
          this.turnProblem(agentId, event.text ?? 'The turn ended with an error.');
        else if (event.result === 'success' && plans)
          this.add(agentId, { kind: 'plans', task: cut(plans, 300) });
        else if (event.result === 'success') this.finished(agentId);
        break;
      }
    }
  }

  /**
   * The majordomo's reply now under way compares plans for the person to
   * choose from. When it ends, a "plans" item takes the place of "finished",
   * and stays until they write to it (or dismiss it): looking at the chat
   * isn't choosing.
   */
  plansComing(agentId: string, task: string): void {
    this.comparing.set(agentId, task);
  }

  /** An issue is done: offers to archive the agents that worked on it (quietly: nothing is waiting on them). */
  offerTidy(issue: IssueRef, agentIds: string[]): void {
    // Done again (after rework): this offer replaces the last one for the issue.
    const old = this.list().filter((i) => i.kind === 'tidy' && i.issue.id === issue.id);
    this.resolve(
      old.map((i) => i.id),
      false,
    );
    const [first] = agentIds;
    if (first) this.add(first, { kind: 'tidy', issue, agentIds }, false);
    else if (old.length) this.publish();
  }

  /** Closes the agent's open questions, telling whoever waits that no answer came. */
  private dropQuestions(agentId: string): void {
    const open = this.openFor(agentId, 'question');
    if (open.length === 0) return;
    this.resolve(open.map((i) => i.id));
    for (const q of open) {
      const reply = this.answers.get(q.id);
      this.answers.delete(q.id);
      reply?.(NO_ANSWER);
    }
  }

  private finished(agentId: string): void {
    if (this.isLookingAt(agentId) || this.delegated(agentId)) return;
    // One "finished" per agent: the newest replaces the last.
    this.resolve(
      this.openFor(agentId, 'done').map((i) => i.id),
      false,
    );
    const reply = this.deps.agents.lastReply(agentId);
    this.add(agentId, { kind: 'done', summary: reply ? cut(reply, 1000) : 'Finished.' });
  }

  private turnProblem(agentId: string, message: string): void {
    if (this.delegated(agentId)) return;
    // An error usually arrives twice (the error, then the turn ending with it): notify once.
    const prev = this.openFor(agentId, 'error');
    const repeat = prev.some((i) => Date.now() - i.createdAt < 5_000);
    this.resolve(
      prev.map((i) => i.id),
      false,
    );
    this.add(agentId, { kind: 'error', message: cut(message, 1000) }, !repeat);
  }

  /** A worker on a task from the majordomo: it reports to the majordomo, not to the person. */
  private delegated(agentId: string): boolean {
    return this.deps.repos.delegations.list({ workerAgentId: agentId, status: 'running' }).length > 0;
  }

  private isLookingAt(agentId: string): boolean {
    return this.viewing.focused && this.viewing.agentId === agentId;
  }

  private seen(agentId: string): void {
    const items = [...this.openFor(agentId, 'done'), ...this.openFor(agentId, 'error')];
    this.resolve(items.map((i) => i.id));
  }

  private openFor<K extends NeedsYouItem['kind']>(
    agentId: string,
    kind: K,
  ): Array<NeedsYouItem & { kind: K }> {
    return this.list().filter(
      (i): i is NeedsYouItem & { kind: K } => i.agentId === agentId && i.kind === kind,
    );
  }

  private add(agentId: string, payload: NeedsYouPayload, ping = true): NeedsYouItem {
    const item = this.deps.repos.needsYou.add(agentId, payload);
    this.publish();
    if (ping) this.ping(item);
    return item;
  }

  private resolve(ids: string[], publish = true): void {
    if (ids.length === 0) return;
    if (this.deps.repos.needsYou.resolve(ids) > 0 && publish) this.publish();
  }

  private publish(): void {
    this.deps.hub.publish({ type: 'needs-you-changed', items: this.list() });
  }

  private ping(item: NeedsYouItem): void {
    // Looking right at it: the chat shows it already.
    if (this.isLookingAt(item.agentId)) return;
    if (inDoNotDisturb(this.deps.dnd(), this.now())) {
      this.held++;
      return;
    }
    const name = this.deps.agents.get(item.agentId)?.name ?? 'An agent';
    this.deps.notify({ ...this.noticeFor(item, name), agentId: item.agentId });
  }

  private noticeFor(item: NeedsYouItem, name: string): Notice {
    switch (item.kind) {
      case 'permission':
        return {
          title: `${name} needs you`,
          body: `Wants to use ${item.tool}. Allow or deny it in the app.`,
        };
      case 'question':
        return { title: `${name} has a question`, body: plainText(item.question, 200) };
      case 'error':
        return { title: `${name} hit an error`, body: oneLine(item.message, 200) };
      case 'done':
        return { title: `${name} finished`, body: plainText(item.summary, 200) };
      case 'plans':
        return { title: 'Plans are ready', body: `Choose one for: ${oneLine(item.task, 160)}` };
      case 'tidy':
        return { title: `${item.issue.id} is done`, body: 'Archive the agents that worked on it?' };
      case 'queued': {
        const room = this.deps.repos.rooms.get(item.roomId)?.name ?? 'A room';
        return {
          title: `${room} has space`,
          body: `Start ${item.issue.id} ${oneLine(item.issue.title, 140)}?`,
        };
      }
    }
  }

  /** Do-not-disturb ended: one summary for everything held back. */
  private flushHeld(): void {
    if (this.held === 0 || inDoNotDisturb(this.deps.dnd(), this.now())) return;
    const open = this.list().length;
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
