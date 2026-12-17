// What each agent waits on, and since when: the work its session runs in the
// background, and the shell commands its turn or a background subagent waits on
// (when that does nothing else). Servers among it are told apart by looking for
// a command that listens on a port. Nobody waits on a server to end, so once one
// is found, the time since it started listening comes off what was counted as
// waiting (ME-186): the time before that, like a slow first build, was work.

import type { BackgroundTask } from '../../shared/agent-events';
import { longRunningPart } from '../dev/serve-guard';
import { subtract, union, type Span } from '../time/spans';

/**
 * When a new command is looked at: most servers listen within a minute, some
 * after an install or a long first build. After these, every SERVING_EVERY_MS
 * until it ends or is found to be one.
 */
const FIRST_CHECKS_MS = [0, 15_000, 60_000, 5 * 60_000];
export const SERVING_EVERY_MS = 5 * 60_000;

/**
 * Commands that watch for changes and never end by themselves, listening on no
 * port, so no check finds them: they're servers from the start (a watcher left
 * running would otherwise count as work for as long as it runs). The shell
 * guard's list (serve-guard): what keeps running but serves on no port.
 */
export const isWatcher = (command: string): boolean => longRunningPart(command)?.serves === false;

/** How long after a command starts its check number `n` is. */
const checkAt = (n: number): number =>
  FIRST_CHECKS_MS[n] ?? FIRST_CHECKS_MS.at(-1)! + (n - FIRST_CHECKS_MS.length + 1) * SERVING_EVERY_MS;

/** How it's waited on: holding the turn open, in the background, or by a background subagent that does nothing else. */
type Role = 'turn' | 'background' | 'subagent';

interface Wait {
  task: BackgroundTask;
  role: Role;
  /** Waited on since then. Null for a subagent while it only waits on commands: those are waits of their own. */
  since: number | null;
  /** The last check that found it listening on nothing. */
  clearAt?: number;
  /** It's a server, listening since then. It stays one until it ends. */
  servingSince?: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface AgentWaits {
  now: Map<string, Wait>;
  /** When it waited on what has since ended, while a command that ran beside it may still turn out to be a server. */
  past: Span[];
}

export class Waits {
  private byAgent = new Map<string, AgentWaits>();

  constructor(private readonly deps: { check: (agentId: string) => void; now: () => number }) {}

  /** All it runs in the background now, or (`held`) all that holds its turn open now. */
  update(agentId: string, tasks: readonly BackgroundTask[], held: boolean): void {
    const now = this.deps.now();
    const waits = this.byAgent.get(agentId) ?? { now: new Map<string, Wait>(), past: [] };
    this.byAgent.set(agentId, waits);
    const listed = held
      ? tasks.map((task) => ({ task, role: 'turn' as Role }))
      : tasks.flatMap((task) => [
          { task, role: 'background' as Role },
          ...(task.waitsOn ?? []).map((t) => ({ task: t, role: 'subagent' as Role })),
        ]);
    for (const { task, role } of listed) this.track(agentId, waits, task, role, now);
    const ids = new Set(listed.map((l) => l.task.id));
    for (const [id, w] of waits.now) {
      if ((w.role === 'turn') !== held || ids.has(id)) continue;
      this.pause(waits, w, now);
      clearTimeout(w.timer);
      waits.now.delete(id);
    }
    this.prune(waits);
  }

  private track(agentId: string, waits: AgentWaits, task: BackgroundTask, role: Role, now: number): void {
    // A command that was waited on and then moved to the background: the same wait carries on.
    const moved = task.heldAs === undefined ? undefined : waits.now.get(task.heldAs);
    if (moved && !waits.now.has(task.id)) {
      waits.now.delete(task.heldAs!);
      waits.now.set(task.id, moved);
    }
    let w = waits.now.get(task.id);
    // A task's command can come after it's listed.
    const named = !w?.task.command && task.command;
    if (w) Object.assign(w, { task, role });
    else waits.now.set(task.id, (w = { task, role, since: now }));
    if (task.waitsOn?.length) this.pause(waits, w, now);
    else w.since ??= now;
    if (!named) return;
    if (isWatcher(task.command!)) w.servingSince ??= w.since ?? now;
    else this.watch(agentId, w);
  }

  /** It's not waited on from now; until now it was, unless it had been found a server. */
  private pause(waits: AgentWaits, w: Wait, now: number): void {
    if (w.since !== null) waits.past.push([w.since, w.servingSince ?? now]);
    w.since = null;
  }

  /** What it runs in the background now, servers too. */
  background(agentId: string): BackgroundTask[] {
    return this.live(agentId)
      .filter((w) => w.role === 'background')
      .map((w) => w.task);
  }

  /** Whether any of that gets anywhere: not a server, nor a subagent that only waits on servers. */
  backgroundWorks(agentId: string): boolean {
    return this.live(agentId).some(
      (w) => w.role !== 'turn' && w.since !== null && w.servingSince === undefined,
    );
  }

  isServer(agentId: string, taskId: string): boolean {
    return this.byAgent.get(agentId)?.now.get(taskId)?.servingSince !== undefined;
  }

  /** What holds its turn open, if only commands do: work it waits on, or servers alone. */
  heldBy(agentId: string): 'commands' | 'servers' | null {
    const held = this.live(agentId).filter((w) => w.role === 'turn');
    if (!held.length) return null;
    return held.every((w) => w.servingSince !== undefined) ? 'servers' : 'commands';
  }

  /**
   * A check begun at `checkedAt` found these commands listening, each since
   * when at the earliest. Returns the time up to `now` it waited on nothing but
   * them since they started listening, or null if none is newly found.
   */
  found(
    agentId: string,
    servers: ReadonlyMap<string, number>,
    checkedAt: number,
    now: number,
  ): Span[] | null {
    const waits = this.byAgent.get(agentId);
    if (!waits) return null;
    const off: Span[] = [];
    for (const [id, w] of waits.now) {
      if (w.since === null || w.servingSince !== undefined || !w.task.command) continue;
      const since = servers.get(id);
      if (since === undefined) {
        w.clearAt = checkedAt;
        continue;
      }
      w.servingSince = Math.min(now, Math.max(since, w.since, w.clearAt ?? 0));
      clearTimeout(w.timer);
      off.push([w.servingSince, now]);
    }
    if (!off.length) return null;
    const waited = this.live(agentId).flatMap((w): Span[] =>
      w.since === null ? [] : [[w.since, w.servingSince ?? now]],
    );
    const alone = subtract(union(off), [...waits.past, ...waited]);
    this.prune(waits);
    return alone;
  }

  /** Its session ended, and all this with it. */
  forget(agentId: string): void {
    for (const w of this.live(agentId)) clearTimeout(w.timer);
    this.byAgent.delete(agentId);
  }

  private live(agentId: string): Wait[] {
    return [...(this.byAgent.get(agentId)?.now.values() ?? [])];
  }

  /** Only commands can be servers. One in the foreground mostly ends within seconds: no check as it starts. */
  private watch(agentId: string, w: Wait, n = w.role === 'background' ? 0 : 1): void {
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

  private prune(waits: AgentWaits): void {
    const from = Math.min(
      ...[...waits.now.values()].flatMap((w) =>
        w.task.command && w.servingSince === undefined && w.since !== null ? [w.since] : [],
      ),
    );
    waits.past = union(waits.past.filter(([, end]) => end > from));
  }
}
