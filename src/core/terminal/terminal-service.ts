// The Terminal tab: runs an engine's real TUI (for Claude, `claude --resume
// <session>`) in a pseudo-terminal, in the agent's folder. Opening it hands
// the session over from chat; closing it hands it back (BUILD_SPEC section 5).

import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import type { AgentManager } from '../agents/agent-manager';
import type { EngineId, EngineInfo } from '../engines/types';
import { buildAgentEnv } from '../env';

/** The part of node-pty this uses, so tests can pass a fake. */
export interface PtyLike {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (e: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export type SpawnPty = (
  file: string,
  args: string[],
  opts: { cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv },
) => PtyLike;

/** How much recent output a terminal keeps, to redraw it when the tab is shown again. */
const BACKLOG_CHARS = 200_000;

interface OpenTerminal {
  id: string;
  agentId: string;
  pty: PtyLike;
  backlog: string;
}

export interface TerminalEvents {
  data(id: string, data: string): void;
  /** A terminal opened or closed. */
  changed(): void;
}

/** On Windows, scripts (claude.cmd from npm) need cmd.exe to run them. */
export function ptyCommand(
  file: string,
  args: string[],
  platform = process.platform,
): { file: string; args: string[] } {
  if (platform !== 'win32') return { file, args };
  // Windows' path rules, whatever this runs on: the decision is about launching on Windows.
  if (win32.isAbsolute(file) && file.toLowerCase().endsWith('.exe')) return { file, args };
  return { file: 'cmd.exe', args: ['/d', '/c', file, ...args] };
}

export class TerminalService {
  private open = new Map<string, OpenTerminal>();
  /** Terminals being opened, by agent. */
  private opening = new Map<string, Promise<{ id: string; backlog: string }>>();

  constructor(
    private readonly deps: {
      agents: AgentManager;
      engines: Partial<Record<EngineId, EngineInfo>>;
      spawn: SpawnPty;
      events: TerminalEvents;
    },
  ) {}

  /** Opens the agent's terminal (or returns the one already open, with its recent output). */
  async openFor(
    agentId: string,
    size: { cols: number; rows: number },
  ): Promise<{ id: string; backlog: string }> {
    const existing = [...this.open.values()].find((t) => t.agentId === agentId);
    if (existing) return { id: existing.id, backlog: existing.backlog };
    // Opening takes a while (the chat session stops first): a second request meanwhile gets the same terminal.
    const pending = this.opening.get(agentId);
    if (pending) return pending;
    const opening = this.start(agentId, size).finally(() => this.opening.delete(agentId));
    this.opening.set(agentId, opening);
    return opening;
  }

  private async start(
    agentId: string,
    size: { cols: number; rows: number },
  ): Promise<{ id: string; backlog: string }> {
    // Before chat stops the session for the terminal, so a refusal doesn't cut a turn short.
    const engineId = this.deps.agents.list().find((a) => a.id === agentId)?.engine;
    const blocked = engineId ? this.deps.engines[engineId]?.terminalBlocked?.() : undefined;
    if (blocked) throw new Error(blocked);
    const { agent, cwd, addDirs } = await this.deps.agents.enterTerminal(agentId);
    const engine = this.deps.engines[agent.engine];
    if (!engine) {
      this.deps.agents.leaveTerminal(agentId);
      throw new Error(`${agent.engine} isn't available yet.`);
    }
    let cmd: { file: string; args: string[]; env?: Record<string, string> };
    try {
      cmd = engine.terminalCommand({
        cwd,
        addDirs,
        sessionId: agent.sessionId ?? undefined,
        model: agent.model ?? undefined,
        permissionMode: agent.permissionMode,
      });
    } catch (err) {
      this.deps.agents.leaveTerminal(agentId);
      throw err;
    }
    const { file, args } = ptyCommand(cmd.file, cmd.args);
    let pty: PtyLike;
    try {
      pty = this.deps.spawn(file, args, {
        cwd,
        cols: size.cols,
        rows: size.rows,
        env: buildAgentEnv(process.env, cmd.env),
      });
    } catch (err) {
      this.deps.agents.leaveTerminal(agentId);
      throw new Error(`Couldn't start the terminal: ${(err as Error).message}`, { cause: err });
    }
    const term: OpenTerminal = { id: randomUUID(), agentId, pty, backlog: '' };
    this.open.set(term.id, term);
    this.deps.events.changed();
    pty.onData((data) => {
      term.backlog = (term.backlog + data).slice(-BACKLOG_CHARS);
      this.deps.events.data(term.id, data);
    });
    pty.onExit(() => {
      if (!this.open.delete(term.id)) return;
      this.deps.agents.leaveTerminal(agentId);
      this.deps.events.changed();
    });
    return { id: term.id, backlog: '' };
  }

  write(id: string, data: string): void {
    this.require(id).pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.require(id).pty.resize(cols, rows);
  }

  /** Ends the terminal; the agent's chat can pick the session up again. */
  close(id: string): void {
    const term = this.open.get(id);
    if (!term) return;
    this.open.delete(id);
    try {
      term.pty.kill();
    } finally {
      this.deps.agents.leaveTerminal(term.agentId);
      this.deps.events.changed();
    }
  }

  /** Which agents have a terminal open, by terminal id. */
  list(): Array<{ id: string; agentId: string }> {
    return [...this.open.values()].map((t) => ({ id: t.id, agentId: t.agentId }));
  }

  closeAll(): void {
    for (const id of [...this.open.keys()]) this.close(id);
  }

  private require(id: string): OpenTerminal {
    const term = this.open.get(id);
    if (!term) throw new Error('That terminal is closed.');
    return term;
  }
}
