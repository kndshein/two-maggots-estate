// Owns agent lifecycles: starts engine sessions on demand, persists the
// transcript, and routes permission prompts to the UI (only a click approves).
// Also keeps each engine under its concurrency cap (extra turns queue), gives
// agents in repo rooms their own git worktree, and hands a session over to
// the terminal and back.

import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';
import type { RoomRegistry } from '../rooms/room-registry';
import { addWorktree, removeWorktree, uncommittedFiles } from '../rooms/worktrees';
import type {
  AgentEvent,
  AgentSession,
  AgentStatus,
  EngineId,
  EngineInfo,
  LoginStatus,
  PermissionDecision,
  PermissionMode,
} from '../engines/types';
import type { Agent, ChatMessage, MessageBody, Room } from '../../shared/models';

interface PendingPermission {
  agentId: string;
  resolve: (d: PermissionDecision) => void;
}

interface LiveAgent {
  session: Promise<AgentSession>;
  /** Open tool cards by toolUseId, so tool_end can update them. */
  tools: Map<string, ChatMessage>;
}

/** Default number of turns one engine runs at once (BUILD_SPEC phase 3). */
export const DEFAULT_CONCURRENCY = 3;

export interface AgentManagerDeps {
  repos: Repos;
  rooms: RoomRegistry;
  hub: EventHub;
  engines: Partial<Record<EngineId, EngineInfo>>;
  /** Latest login check per engine. Agents only start when it is ok. */
  loginStatus: (engine: EngineId) => LoginStatus | undefined;
  /** Where agents' git worktrees go. Without it, agents work in the room folder itself. */
  worktreesDir?: string;
  /** Turns each engine may run at once; more wait in a queue. */
  concurrency?: (engine: EngineId) => number;
}

export class AgentManager {
  private live = new Map<string, LiveAgent>();
  private pending = new Map<string, PendingPermission>();
  /** Agents with a turn under way: they count toward their engine's cap. */
  private running = new Set<string>();
  /** Agents waiting for a free slot, oldest first, with what they were sent. */
  private queue: Array<{ agentId: string; texts: string[] }> = [];
  /** Agents whose session is open in the terminal: chat can't drive it meanwhile. */
  private inTerminal = new Set<string>();

  constructor(private readonly deps: AgentManagerDeps) {}

  list(): Agent[] {
    return this.deps.repos.agents.list();
  }

  messages(agentId: string): ChatMessage[] {
    return this.deps.repos.messages.list(agentId);
  }

  /** Creates an agent; in a repo room it gets its own worktree and branch. */
  async create(input: { roomId: string; name: string; model?: string; engine?: EngineId }): Promise<Agent> {
    const room = this.deps.rooms.get(input.roomId);
    if (!room) throw new Error('That room no longer exists.');
    const worktree =
      room.kind === 'repo' && this.deps.worktreesDir
        ? await addWorktree({
            repo: room.path,
            root: this.deps.worktreesDir,
            roomId: room.id,
            agentName: input.name,
          })
        : null;
    const agent = this.deps.repos.agents.create({
      roomId: input.roomId,
      name: input.name,
      engine: input.engine ?? 'claude',
      model: input.model || null,
    });
    if (worktree) this.deps.repos.agents.setWorktree(agent.id, worktree.path, worktree.branch);
    this.publishAgents();
    return this.requireAgent(agent.id);
  }

  /**
   * Sends a message. Mid-turn it steers; otherwise it starts a turn, or waits
   * in the queue while the engine is at its cap.
   */
  async send(agentId: string, text: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (this.inTerminal.has(agentId)) {
      throw new Error(`${agent.name} is open in the terminal. Close the terminal to chat here again.`);
    }
    const queued = this.queue.find((q) => q.agentId === agentId);
    if (queued) {
      queued.texts.push(text);
      this.addMessage(agentId, { type: 'user', text });
      return;
    }
    if (!this.running.has(agentId) && this.runningCount(agent.engine) >= this.cap(agent.engine)) {
      this.queue.push({ agentId, texts: [text] });
      this.addMessage(agentId, { type: 'user', text });
      this.setStatus(agentId, 'queued');
      return;
    }
    // Take the slot before starting, so two quick sends can't both squeeze under the cap.
    const steering = this.running.has(agentId);
    this.running.add(agentId);
    let session: AgentSession;
    try {
      session = await this.ensureSession(agent);
    } catch (err) {
      if (!steering) this.turnDone(agentId);
      throw err;
    }
    this.addMessage(agentId, { type: 'user', text });
    await session.send(text);
  }

  /** Starts (or resumes) the agent's session without sending anything. */
  async resume(agentId: string): Promise<void> {
    await this.ensureSession(this.requireAgent(agentId));
  }

  async interrupt(agentId: string): Promise<void> {
    if (this.dequeue(agentId)) {
      this.addMessage(agentId, { type: 'turn_end', result: 'interrupted' });
      this.setStatus(agentId, 'idle');
      return;
    }
    const live = this.live.get(agentId);
    if (!live) return;
    await (await live.session).interrupt();
  }

  async stop(agentId: string): Promise<void> {
    if (this.dequeue(agentId)) this.setStatus(agentId, 'idle');
    const live = this.live.get(agentId);
    if (!live) return;
    this.cancelPermissions(agentId);
    await (await live.session).stop();
  }

  /** Changes how the agent asks before using tools; applies at once if it is running. */
  async setPermissionMode(agentId: string, mode: PermissionMode): Promise<void> {
    this.requireAgent(agentId);
    this.deps.repos.agents.setPermissionMode(agentId, mode);
    const live = this.live.get(agentId);
    if (live) await (await live.session).setPermissionMode(mode);
    this.publishAgents();
  }

  /** Files with uncommitted changes in the agent's worktree, to ask before archiving. */
  async uncommitted(agentId: string): Promise<string[]> {
    const agent = this.requireAgent(agentId);
    return agent.worktreePath ? uncommittedFiles(agent.worktreePath) : [];
  }

  /**
   * Stops the agent, removes its worktree (its branch is kept) and archives it.
   * Refuses if the worktree has uncommitted changes, unless told to discard them.
   */
  async archive(agentId: string, opts: { discardChanges?: boolean } = {}): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (this.inTerminal.has(agentId)) throw new Error(`Close ${agent.name}'s terminal first.`);
    if (agent.worktreePath && !opts.discardChanges) {
      const files = await uncommittedFiles(agent.worktreePath);
      if (files.length > 0) {
        throw new Error(
          `${agent.name} has uncommitted changes in ${files.length} file${files.length === 1 ? '' : 's'}.`,
        );
      }
    }
    await this.stop(agentId);
    const room = this.deps.rooms.get(agent.roomId);
    if (agent.worktreePath && room) await removeWorktree(room.path, agent.worktreePath);
    this.deps.repos.agents.setWorktree(agentId, null, agent.branch);
    this.deps.repos.agents.archive(agentId);
    this.publishAgents();
  }

  /**
   * Stops every agent in a room, then deletes the room and its agents. Clean
   * worktrees are removed; any with uncommitted changes stay on disk.
   */
  async removeRoom(roomId: string): Promise<void> {
    const room = this.deps.rooms.get(roomId);
    const agents = this.deps.repos.agents.list({ includeArchived: true }).filter((a) => a.roomId === roomId);
    await Promise.all(agents.map((a) => this.stop(a.id)));
    for (const a of agents) {
      if (!a.worktreePath || !room) continue;
      const dirty = await uncommittedFiles(a.worktreePath).catch(() => ['?']);
      if (dirty.length === 0) await removeWorktree(room.path, a.worktreePath).catch(() => undefined);
    }
    this.deps.rooms.remove(roomId);
    this.publishAgents();
  }

  respondPermission(requestId: string, decision: PermissionDecision): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error('That permission request is no longer open.');
    this.pending.delete(requestId);
    p.resolve(decision);
    this.deps.hub.publish({
      type: 'permission-resolved',
      agentId: p.agentId,
      requestId,
      outcome: decision.behavior,
    });
  }

  /**
   * Hands the agent's session to the terminal: interrupts and closes the chat
   * session so two processes never drive one session. Returns where to run it.
   */
  async enterTerminal(agentId: string): Promise<{ agent: Agent; room: Room; cwd: string }> {
    const agent = this.requireAgent(agentId);
    const room = this.deps.rooms.get(agent.roomId);
    if (!room) throw new Error('This agent’s room no longer exists.');
    if (this.queue.some((q) => q.agentId === agentId)) {
      throw new Error(`${agent.name} has a message waiting in the queue. Interrupt it first.`);
    }
    this.inTerminal.add(agentId);
    await this.stop(agentId);
    return { agent: this.requireAgent(agentId), room, cwd: agent.worktreePath ?? room.path };
  }

  /** The terminal closed: chat can resume the session on the next message. */
  leaveTerminal(agentId: string): void {
    this.inTerminal.delete(agentId);
    this.setStatus(agentId, 'idle');
  }

  /** Interrupts and closes every live session (app quit). */
  async shutdown(): Promise<void> {
    this.queue = [];
    await Promise.all([...this.live.keys()].map((id) => this.stop(id).catch(() => undefined)));
  }

  private cap(engine: EngineId): number {
    return Math.max(1, this.deps.concurrency?.(engine) ?? DEFAULT_CONCURRENCY);
  }

  private runningCount(engine: EngineId): number {
    let n = 0;
    for (const id of this.running) if (this.deps.repos.agents.get(id)?.engine === engine) n++;
    return n;
  }

  private dequeue(agentId: string): boolean {
    const i = this.queue.findIndex((q) => q.agentId === agentId);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    return true;
  }

  /** A turn ended: free its slot and start the next queued agent of that engine. */
  private turnDone(agentId: string): void {
    if (!this.running.delete(agentId)) return;
    const engine = this.deps.repos.agents.get(agentId)?.engine;
    if (engine) this.drain(engine);
  }

  private drain(engine: EngineId): void {
    while (this.runningCount(engine) < this.cap(engine)) {
      const i = this.queue.findIndex((q) => this.deps.repos.agents.get(q.agentId)?.engine === engine);
      if (i < 0) return;
      const [next] = this.queue.splice(i, 1);
      if (!next) return;
      const agent = this.deps.repos.agents.get(next.agentId);
      if (!agent || agent.archivedAt) continue;
      this.running.add(agent.id);
      // Everything sent while it waited goes as one message; the transcript already has each.
      this.ensureSession(agent)
        .then((session) => session.send(next.texts.join('\n\n')))
        .catch((err: Error) => {
          this.addMessage(agent.id, { type: 'error', message: err.message });
          this.setStatus(agent.id, 'error');
          this.turnDone(agent.id);
        });
    }
  }

  private setStatus(agentId: string, status: AgentStatus): void {
    this.deps.repos.agents.setStatus(agentId, status);
    this.deps.hub.publish({ type: 'agent-event', agentId, event: { kind: 'status', status } });
  }

  private requireAgent(agentId: string): Agent {
    const agent = this.deps.repos.agents.get(agentId);
    if (!agent || agent.archivedAt) throw new Error('That agent no longer exists.');
    return agent;
  }

  private ensureSession(agent: Agent): Promise<AgentSession> {
    const existing = this.live.get(agent.id);
    if (existing) return existing.session;

    const engine = this.deps.engines[agent.engine];
    if (!engine) return Promise.reject(new Error(`${agent.engine} isn't available yet.`));
    const login = this.deps.loginStatus(agent.engine);
    if (!login?.ok) {
      return Promise.reject(
        new Error(`${engine.displayName} isn't ready: ${login?.detail ?? 'login not checked yet.'}`),
      );
    }
    const room = this.deps.rooms.get(agent.roomId);
    if (!room) return Promise.reject(new Error('This agent’s room no longer exists.'));

    const where = agent.branch ? ` on the git branch "${agent.branch}" (its own worktree)` : '';
    const live: LiveAgent = {
      tools: new Map(),
      session: engine.start({
        agentId: agent.id,
        cwd: agent.worktreePath ?? room.path,
        model: agent.model ?? undefined,
        resumeSessionId: agent.sessionId ?? undefined,
        permissionMode: agent.permissionMode,
        systemPromptAppend: `You are "${agent.name}", one of several agents working in Twerkspace, in the room "${room.name}"${where}.`,
        onPermission: (req) =>
          new Promise<PermissionDecision>((resolve) => {
            this.pending.set(req.requestId, { agentId: req.agentId, resolve });
          }),
      }),
    };
    this.live.set(agent.id, live);
    live.session.then(
      (session) => void this.pump(agent.id, live, session),
      () => {
        this.live.delete(agent.id);
        this.turnDone(agent.id);
      },
    );
    return live.session;
  }

  private async pump(agentId: string, live: LiveAgent, session: AgentSession): Promise<void> {
    try {
      for await (const event of session.events) this.handle(agentId, live, event);
    } catch (err) {
      this.handle(agentId, live, { kind: 'error', message: (err as Error).message });
    } finally {
      if (this.live.get(agentId) === live) this.live.delete(agentId);
      this.cancelPermissions(agentId);
      this.turnDone(agentId);
    }
  }

  private handle(agentId: string, live: LiveAgent, event: AgentEvent): void {
    const { repos, hub } = this.deps;
    hub.publish({ type: 'agent-event', agentId, event });
    switch (event.kind) {
      case 'session':
        repos.agents.setSessionId(agentId, event.sessionId);
        break;
      case 'status':
        repos.agents.setStatus(agentId, event.status);
        break;
      case 'assistant_text':
        if (!event.partial) this.addMessage(agentId, { type: 'assistant', text: event.text });
        break;
      case 'tool_start':
        live.tools.set(
          event.toolUseId,
          this.addMessage(agentId, {
            type: 'tool',
            toolUseId: event.toolUseId,
            tool: event.tool,
            input: event.input,
            startedAt: Date.now(),
          }),
        );
        break;
      case 'tool_end': {
        const msg = live.tools.get(event.toolUseId);
        if (!msg || msg.body.type !== 'tool') break;
        live.tools.delete(event.toolUseId);
        const body: MessageBody = { ...msg.body, ok: event.ok, summary: event.summary, endedAt: Date.now() };
        repos.messages.updateBody(msg.id, body);
        hub.publish({ type: 'message', message: { ...msg, body } });
        break;
      }
      case 'turn_end':
        this.cancelPermissions(agentId);
        this.addMessage(agentId, {
          type: 'turn_end',
          result: event.result,
          text: event.result === 'error' ? event.text : undefined,
        });
        this.turnDone(agentId);
        break;
      case 'error':
        this.addMessage(agentId, { type: 'error', message: event.message });
        break;
      case 'permission_request':
        break;
    }
  }

  private addMessage(agentId: string, body: MessageBody): ChatMessage {
    const message = this.deps.repos.messages.add(agentId, body);
    this.deps.hub.publish({ type: 'message', message });
    return message;
  }

  private cancelPermissions(agentId: string): void {
    for (const [requestId, p] of this.pending) {
      if (p.agentId !== agentId) continue;
      this.pending.delete(requestId);
      p.resolve({ behavior: 'deny', message: 'Cancelled' });
      this.deps.hub.publish({ type: 'permission-resolved', agentId, requestId, outcome: 'cancelled' });
    }
  }

  private publishAgents(): void {
    this.deps.hub.publish({ type: 'agents-changed', agents: this.list() });
  }
}
