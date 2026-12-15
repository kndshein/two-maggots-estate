// Stops what agents leave running: processes run from an agent's worktree
// whose parent (a shell, a Claude Code session) is gone. Runs at set moments
// (app start, a task or its background work ending, a session stopping,
// before an archive), never on a timer.

import type { Agent } from '../../shared/models';
import {
  descendants,
  leftoversText,
  MAY_STILL_HOLD,
  orphansUnder,
  runsFromAgent,
  stopTrees,
  type KillTree,
  type ProcessScanner,
} from '../util/processes';
import { killTree } from '../util/kill-tree';

export interface JanitorDeps {
  scanner: ProcessScanner;
  worktreesDir: string;
  /** Agents, archived ones included, to say whose worktree it ran from. */
  agents(): Agent[];
  /** A note in the agent's chat, and a message to the majordomo (null: the majordomo alone). */
  report(agentId: string | null, text: string): void;
  kill?: KillTree;
}

export class Janitor {
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;

  constructor(private readonly deps: JanitorDeps) {}

  /**
   * Sweeps now. Asked while a sweep runs, it resolves after one more that
   * starts once that ends, so what the caller has just stopped is covered.
   */
  sweep(): Promise<void> {
    if (!this.running) {
      const run: Promise<void> = this.run().finally(() => {
        if (this.running === run) this.running = null;
      });
      this.running = run;
      return run;
    }
    this.next ??= this.running
      .catch(() => undefined)
      .then(() => {
        this.next = null;
        return this.sweep();
      });
    return this.next;
  }

  private async run(): Promise<void> {
    const list = await this.deps.scanner.list();
    const roots = orphansUnder(this.deps.worktreesDir, list);
    if (roots.length === 0) return;
    const agents = this.deps.agents();
    for (const root of roots) {
      // The top may be a shell, whose command line names no folder: its tree says whose it is.
      const tree = [root, ...descendants(root.pid, list)];
      const agent = agents.find((a) => tree.some((p) => runsFromAgent(p, a)));
      const res = await stopTrees(this.deps.scanner, [root], this.deps.kill ?? killTree);
      const text = leftoversText(
        res,
        agent
          ? `from ${agent.name}'s worktree after what started it ended`
          : 'from an agent worktree after what started it ended',
        MAY_STILL_HOLD,
      );
      if (text) this.deps.report(agent && !agent.archivedAt ? agent.id : null, text);
    }
  }
}
