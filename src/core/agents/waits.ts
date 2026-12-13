// What each agent waits on, and since when: the work its session runs in the
// background, and the shell commands holding its turn open (when the turn does
// nothing else). Servers among it are told apart by looking for a command that
// listens on a port. Nobody waits on a server to end, so once one is found, the
// time since it started listening comes off what was counted as waiting (ME-186):
// the time before that, like a slow first build, was work.

import type { BackgroundTask } from '../../shared/agent-events';
import { subtract, union, type Span } from '../time/spans';

/**
 * When a new command is looked at: most servers listen within a minute, some
 * after an install or a long first build. After these, every SERVING_EVERY_MS
 * until it ends or is found to be one.
 */
const FIRST_CHECKS_MS = [0, 15_000, 60_000, 5 * 60_000];
export const SERVING_EVERY_MS = 5 * 60_000;

/** How long after a command starts its check number `n` is. */
const checkAt = (n: number): number =>
  FIRST_CHECKS_MS[n] ?? FIRST_CHECKS_MS.at(-1)! + (n - FIRST_CHECKS_MS.length + 1) * SERVING_EVERY_MS;

interface Wait {
  task: BackgroundTask;
  /** It holds the turn open, rather than running in the background. */
  held: boolean;
  start: number;
  end?: number;
  /** The last check that found it listening on nothing. */
  clearAt?: number;
  /** It's a server, listening since then. It stays one until it ends. */
  servingSince?: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class Waits {
  private byAgent = new Map<string, Map<string, Wait>>();

  constructor(private readonly deps: { check: (agentId: string) => void; now: () => number }) {}

  /** All it runs in the background now, or (`held`) all that holds its turn open now. */
  update(agentId: string, tasks: readonly BackgroundTask[], held: boolean): void {
    const now = this.deps.now();
    const waits = this.byAgent.get(agentId) ?? new Map<string, Wait>();
    this.byAgent.set(agentId, waits);
    for (const task of tasks) {
      // A command that held the turn and was moved to the background: the same wait carries on.
      const moved = task.heldAs === undefined ? undefined : waits.get(task.heldAs);
      if (moved && !waits.has(task.id)) {
        waits.delete(task.heldAs!);
        waits.set(task.id, moved);
        moved.held = held;
      }
      const w = waits.get(task.id);
      if (w && w.end === undefined) {
        // A task's command can come after it's listed.
        const named = !w.task.command && task.command;
        w.task = task;
        if (named) this.watch(agentId, w);
        continue;
      }
      const started: Wait = { task, held, start: now };
      waits.set(task.id, started);
      this.watch(agentId, started);
    }
    const ids = new Set(tasks.map((t) => t.id));
    for (const [id, w] of waits) {
      if (w.held !== held || w.end !== undefined || ids.has(id)) continue;
      w.end = now;
      clearTimeout(w.timer);
    }
    this.prune(waits);
  }

  /** What it runs in the background now, servers too. */
  background(agentId: string): BackgroundTask[] {
    return this.live(agentId)
      .filter((w) => !w.held)
      .map((w) => w.task);
  }

  isServer(agentId: string, taskId: string): boolean {
    const w = this.byAgent.get(agentId)?.get(taskId);
    return w?.end === undefined && w?.servingSince !== undefined;
  }

  /** What holds its turn open, if only commands do: work it waits on, or servers alone. */
  heldBy(agentId: string): 'commands' | 'servers' | null {
    const held = this.live(agentId).filter((w) => w.held);
    if (!held.length) return null;
    return held.every((w) => w.servingSince !== undefined) ? 'servers' : 'commands';
  }

  /**
   * A check begun at `checkedAt` found these commands listening, each since
   * when at the earliest. Returns the time it waited on nothing but them since
   * they started listening, or null if none is newly found.
   */
  found(agentId: string, servers: ReadonlyMap<string, number>, checkedAt: number): Span[] | null {
    const waits = this.byAgent.get(agentId);
    if (!waits) return null;
    const now = this.deps.now();
    const off: Span[] = [];
    for (const [id, w] of waits) {
      if (w.end !== undefined || w.servingSince !== undefined || !w.task.command) continue;
      const since = servers.get(id);
      if (since === undefined) {
        w.clearAt = checkedAt;
        continue;
      }
      w.servingSince = Math.min(now, Math.max(since, w.start, w.clearAt ?? 0));
      clearTimeout(w.timer);
      off.push([w.servingSince, now]);
    }
    if (!off.length) return null;
    const waited = [...waits.values()].map((w): Span => [w.start, w.servingSince ?? w.end ?? now]);
    this.prune(waits);
    return subtract(union(off), waited);
  }

  /** Its session ended, and all this with it. */
  forget(agentId: string): void {
    for (const w of this.live(agentId)) clearTimeout(w.timer);
    this.byAgent.delete(agentId);
  }

  private live(agentId: string): Wait[] {
    return [...(this.byAgent.get(agentId)?.values() ?? [])].filter((w) => w.end === undefined);
  }

  /** Only commands can be servers. One holding a turn mostly ends within seconds: no check as it starts. */
  private watch(agentId: string, w: Wait, n = w.held ? 1 : 0): void {
    if (!w.task.command) return;
    w.timer = setTimeout(
      () => {
        this.watch(agentId, w, n + 1);
        this.deps.check(agentId);
      },
      checkAt(n) - (n ? checkAt(n - 1) : 0),
    );
    w.timer.unref?.();
  }

  /** What ended is kept only while a command that ran beside it may still turn out to be a server. */
  private prune(waits: Map<string, Wait>): void {
    const from = Math.min(
      ...[...waits.values()]
        .filter((w) => w.end === undefined && w.task.command && w.servingSince === undefined)
        .map((w) => w.start),
    );
    for (const [id, w] of waits) if (w.end !== undefined && w.end <= from) waits.delete(id);
  }
}
