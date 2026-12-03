// Owns agent lifecycles: starts engine sessions on demand, persists the
// transcript, and routes permission prompts to the UI (only a click approves).

import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';
import type { RoomRegistry } from '../rooms/room-registry';
import type {
  AgentEvent,
  AgentSession,
  EngineId,
  EngineInfo,
  LoginStatus,
  PermissionDecision,
} from '../engines/types';
import type { Agent, ChatMessage, MessageBody } from '../../shared/models';

interface PendingPermission {
  agentId: string;
  resolve: (d: PermissionDecision) => void;
}

interface LiveAgent {
  session: Promise<AgentSession>;
  /** Open tool cards by toolUseId, so tool_end can update them. */
  tools: Map<string, ChatMessage>;
}

export interface AgentManagerDeps {
  repos: Repos;
  rooms: RoomRegistry;
  hub: EventHub;
  engines: Partial<Record<EngineId, EngineInfo>>;
  /** Latest login check per engine. Agents only start when it is ok. */
  loginStatus: (engine: EngineId) => LoginStatus | undefined;
}

export class AgentManager {
  private live = new Map<string, LiveAgent>();
  private pending = new Map<string, PendingPermission>();

  constructor(private readonly deps: AgentManagerDeps) {}

  list(): Agent[] {
    return this.deps.repos.agents.list();
  }

  messages(agentId: string): ChatMessage[] {
    return this.deps.repos.messages.list(agentId);
  }

  create(input: { roomId: string; name: string; model?: string; engine?: EngineId }): Agent {
    if (!this.deps.rooms.get(input.roomId)) throw new Error('That room no longer exists.');
    const agent = this.deps.repos.agents.create({
      roomId: input.roomId,
      name: input.name,
      engine: input.engine ?? 'claude',
      model: input.model || null,
    });
    this.publishAgents();
    return agent;
  }

  async send(agentId: string, text: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    const session = await this.ensureSession(agent);
    this.addMessage(agentId, { type: 'user', text });
    await session.send(text);
  }

  /** Starts (or resumes) the agent's session without sending anything. */
  async resume(agentId: string): Promise<void> {
    await this.ensureSession(this.requireAgent(agentId));
  }

  async interrupt(agentId: string): Promise<void> {
    const live = this.live.get(agentId);
    if (!live) return;
    await (await live.session).interrupt();
  }

  async stop(agentId: string): Promise<void> {
    const live = this.live.get(agentId);
    if (!live) return;
    this.cancelPermissions(agentId);
    await (await live.session).stop();
  }

  async archive(agentId: string): Promise<void> {
    await this.stop(agentId);
    this.deps.repos.agents.archive(agentId);
    this.publishAgents();
  }

  /** Stops every agent in a room, then deletes the room and its agents. */
  async removeRoom(roomId: string): Promise<void> {
    const agents = this.deps.repos.agents.list({ includeArchived: true }).filter((a) => a.roomId === roomId);
    await Promise.all(agents.map((a) => this.stop(a.id)));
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

  /** Interrupts and closes every live session (app quit). */
  async shutdown(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.stop(id).catch(() => undefined)));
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

    const live: LiveAgent = {
      tools: new Map(),
      session: engine.start({
        agentId: agent.id,
        cwd: room.path,
        model: agent.model ?? undefined,
        resumeSessionId: agent.sessionId ?? undefined,
        systemPromptAppend: `You are "${agent.name}", one of several agents working in Twerkspace, in the room "${room.name}".`,
        onPermission: (req) =>
          new Promise<PermissionDecision>((resolve) => {
            this.pending.set(req.requestId, { agentId: req.agentId, resolve });
          }),
      }),
    };
    this.live.set(agent.id, live);
    live.session.then(
      (session) => void this.pump(agent.id, live, session),
      () => this.live.delete(agent.id),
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
