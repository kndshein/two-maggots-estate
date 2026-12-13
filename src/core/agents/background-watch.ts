// Work workers leave running in the background (a reviewer, a CI watch) and
// wait on: not servers, which run until stopped (AgentManager.awaitedBackground).
// Its time counts toward the issue until it ends (see TimeKeeper), and nothing
// stops it by itself: instead, every CHECK_EVERY_MS while it runs, it's checked
// on, so the person and the majordomo can tell real work from stuck.

import type { LongRunningWork } from '../../shared/models';
import type { AgentManager } from './agent-manager';

export const CHECK_EVERY_MS = 30 * 60_000;

export type { LongRunningWork };

export class BackgroundWatch {
  private watched = new Map<
    string,
    { since: number; checks: number; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly deps: {
      agents: AgentManager;
      /** A check found it still running. */
      checked: (work: LongRunningWork) => void;
      /** What `list` returns changed. */
      changed?: () => void;
      /** Tests shorten it. */
      everyMs?: () => number;
    },
  ) {
    // A turn's end can leave work running without a background event of its own.
    deps.agents.onBackgroundChange((id) => this.update(id));
    deps.agents.onTurnEnd((id) => this.update(id));
  }

  /** Work that has run past at least one check. */
  list(): LongRunningWork[] {
    return [...this.watched].flatMap(([agentId, w]) =>
      w.checks ? [this.work(agentId, w.since, w.checks)] : [],
    );
  }

  /** For tests' teardown: in the app, the timers don't hold it open and checks stop once it's closing. */
  close(): void {
    for (const w of this.watched.values()) clearTimeout(w.timer);
    this.watched.clear();
  }

  private update(agentId: string): void {
    const w = this.watched.get(agentId);
    if (this.running(agentId)) {
      if (!w) this.schedule(agentId, Date.now(), 0);
      // What it runs changed: a listed row shows it now, not at the next check.
      else if (w.checks) this.deps.changed?.();
      return;
    }
    if (!w) return;
    clearTimeout(w.timer);
    this.watched.delete(agentId);
    if (w.checks) this.deps.changed?.();
  }

  /** A worker's (the majordomo's own isn't watched) with work running in the background. */
  private running(agentId: string): boolean {
    const { agents } = this.deps;
    const agent = agents.get(agentId);
    return !!agent && agent.role !== 'lead' && agents.awaitedBackground(agentId).length > 0;
  }

  private schedule(agentId: string, since: number, checks: number): void {
    const at = since + (checks + 1) * this.every();
    const timer = setTimeout(() => this.check(agentId), Math.max(0, at - Date.now()));
    timer.unref?.();
    this.watched.set(agentId, { since, checks, timer });
  }

  private check(agentId: string): void {
    const w = this.watched.get(agentId);
    if (!w || this.deps.agents.isClosing()) return;
    if (!this.running(agentId)) return this.update(agentId);
    // After a sleep, one check with the time it's really run, not one per check missed.
    const checks = Math.max(w.checks + 1, Math.floor((Date.now() - w.since) / this.every()));
    this.schedule(agentId, w.since, checks);
    this.deps.checked(this.work(agentId, w.since, checks));
    this.deps.changed?.();
  }

  private work(agentId: string, since: number, checks: number): LongRunningWork {
    return {
      agentId,
      since,
      runningMs: checks * this.every(),
      tasks: this.deps.agents.awaitedBackground(agentId).map((t) => t.description),
    };
  }

  private every(): number {
    return this.deps.everyMs?.() ?? CHECK_EVERY_MS;
  }
}
