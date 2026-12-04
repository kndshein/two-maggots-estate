// The majordomo's tools (BUILD_SPEC phase 5): see the rooms and agents, hand
// tasks to agents (creating or moving one if needed), check on them, collect
// their answers. Every hand-off is logged in `delegations`, and when a worker's
// turn ends the majordomo gets a message, so it never has to poll.
//
// Guardrails: only the majordomo gets these tools (one level deep); nothing
// here can answer a permission prompt; at most 5 agents per goal and 5 tasks
// out at once; an agent that fails 3 tasks in a row needs the person.

import { z } from 'zod';
import { MAJORDOMO_NAME, type AgentManager, type TurnResult } from '../agents/agent-manager';
import type { Repos } from '../db';
import type { AppTool, EngineId } from '../engines/types';
import { AVAILABLE_ENGINES } from '../../shared/agent-events';
import type { RoomRegistry } from '../rooms/room-registry';
import { uncommittedFiles } from '../rooms/worktrees';
import type { Agent, Delegation, Room } from '../../shared/models';

export const MAX_OUT = 5;
export const MAX_AGENTS_PER_GOAL = 5;
export const MAX_FAILURES_IN_A_ROW = 3;
/** Tasks per goal before the majordomo has to check with the person: stops hand-off loops. */
export const MAX_TASKS_PER_GOAL = 10;

const NAMES = [
  'Pip',
  'Moss',
  'Fern',
  'Wren',
  'Bramble',
  'Clover',
  'Juniper',
  'Hazel',
  'Rowan',
  'Sage',
  'Tansy',
  'Basil',
  'Thistle',
  'Marigold',
  'Acorn',
  'Willow',
];

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
const json = (v: unknown) => JSON.stringify(v, null, 2);

export class LeadService {
  constructor(
    private readonly deps: {
      agents: AgentManager;
      repos: Repos;
      rooms: RoomRegistry;
      /** Asks the person (Needs-you item + notification); resolves with the answer. */
      ask?: (agentId: string, question: string, options?: string[]) => Promise<string>;
    },
  ) {
    deps.agents.onTurnEnd((agentId, result) => this.turnEnded(agentId, result));
  }

  tools(): AppTool[] {
    return [
      {
        name: 'list_rooms',
        description: 'Lists the rooms: each is a git repo or a workspace folder, with the agents in it.',
        input: {},
        run: async () => json(this.listRooms()),
      },
      {
        name: 'list_agents',
        description:
          'Lists the agents (not you) with their room, engine, status, git branch, the task they are on (currentTask) and the last task you gave them (lastTask). Also lists the engines agents can run on and whether each is ready.',
        input: {},
        run: async () => json({ agents: this.listAgents(), engines: this.deps.agents.engines() }),
      },
      {
        name: 'delegate',
        description:
          'Hands a task to an agent. Give `agent` to use an existing one where it is, or just `room` to create a new agent there (optionally named `name`). Agents keep their context in their room: to move one to a different `room`, you must also pass `move: true`, and it starts fresh there. Returns a delegation id. You get a message when the agent finishes.',
        input: {
          task: z.string().min(1).max(20_000).describe('What to do, with enough context to do it alone.'),
          room: z.string().max(200).optional().describe('Room id or name.'),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
          name: z.string().max(80).optional().describe('Name for a new agent.'),
          engine: z
            .enum(AVAILABLE_ENGINES)
            .optional()
            .describe(
              'Engine for a new agent. Default claude. Pick another only when the person asks for it.',
            ),
          move: z
            .boolean()
            .optional()
            .describe('Move `agent` to `room`. Only when nothing in that room fits: it loses its session.'),
        },
        run: async (a) => this.delegate(a as Parameters<LeadService['delegate']>[0]),
      },
      {
        name: 'check',
        description: "A delegation's status and the agent's latest reply.",
        input: { delegationId: z.string().min(1).max(100) },
        run: async (a) => json(this.check(String(a.delegationId))),
      },
      {
        name: 'collect',
        description:
          "A delegation's final answer, plus the agent's branch and any files it left uncommitted.",
        input: { delegationId: z.string().min(1).max(100) },
        run: async (a) => json(await this.collect(String(a.delegationId))),
      },
      {
        name: 'cancel',
        description: 'Interrupts the agent working on a delegation and marks it cancelled.',
        input: { delegationId: z.string().min(1).max(100) },
        run: async (a) => this.cancel(String(a.delegationId)),
      },
      {
        name: 'ask_papa',
        description:
          'Asks the person a question and waits for the answer. They get a notification, so use it when you need a decision to go on, for example mid-way through a goal. Offer short options when the choice is clear.',
        input: {
          question: z.string().min(1).max(2_000),
          options: z.array(z.string().min(1).max(200)).max(6).optional().describe('Choices to offer.'),
        },
        run: async (a) => {
          const lead = this.deps.agents.lead();
          if (!lead || !this.deps.ask)
            throw new Error("Can't reach the person from here; ask in your reply.");
          const answer = await this.deps.ask(lead.id, String(a.question), a.options as string[] | undefined);
          return `The person answered: ${answer}`;
        },
      },
    ];
  }

  listRooms() {
    const workers = this.workers();
    return this.deps.rooms.list().map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      path: r.path,
      repos: r.repos,
      agents: workers.filter((a) => a.roomId === r.id).map((a) => a.name),
    }));
  }

  private engineName(id: EngineId): string {
    return this.deps.agents.engines().find((e) => e.id === id)?.name ?? id;
  }

  listAgents() {
    return this.workers().map((a) => {
      const last = this.deps.repos.delegations.list({ workerAgentId: a.id })[0];
      return {
        id: a.id,
        name: a.name,
        room: this.roomName(a),
        engine: a.engine,
        status: a.status,
        branch: a.branch,
        currentTask: last?.status === 'running' ? last.task : null,
        lastTask: last ? clip(last.task, 300) : null,
      };
    });
  }

  async delegate(args: {
    task: string;
    room?: string;
    agent?: string;
    name?: string;
    move?: boolean;
    engine?: EngineId;
  }): Promise<string> {
    const { agents, repos } = this.deps;
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo.');
    if (repos.delegations.list({ status: 'running' }).length >= MAX_OUT) {
      throw new Error(
        `${MAX_OUT} tasks are already out. Wait for one to finish (you'll get a message), or cancel one.`,
      );
    }
    const room = args.room ? this.findRoom(args.room) : undefined;
    const existing = args.agent ? this.findWorker(args.agent) : undefined;
    if (!existing && !room) {
      throw new Error('Say which room the task is for (room), or which agent should do it (agent).');
    }

    if (existing && args.engine && existing.engine !== args.engine) {
      throw new Error(
        `${existing.name} runs on ${this.engineName(existing.engine)}, not ${this.engineName(args.engine)}. Leave out agent to have a new ${this.engineName(args.engine)} agent do it.`,
      );
    }
    if (!existing && args.engine) {
      const engine = this.deps.agents.engines().find((e) => e.id === args.engine);
      if (!engine) throw new Error(`${args.engine} isn't available.`);
      if (!engine.ready) throw new Error(`${engine.name} isn't ready: ${engine.detail}`);
    }

    if (existing && room && existing.roomId !== room.id && !args.move) {
      throw new Error(
        `${existing.name} works in ${this.roomName(existing)} and keeps its context there; moving it to ${room.name} starts it fresh. Use an agent already in ${room.name}, or a new one there (leave out agent). If moving ${existing.name} really is best, call delegate again with move: true.`,
      );
    }

    if (existing) {
      if (agents.isBusy(existing.id)) {
        throw new Error(`${existing.name} is busy with something else. Pick another agent, or wait.`);
      }
      const recent = repos.delegations.list({ workerAgentId: existing.id }).slice(0, MAX_FAILURES_IN_A_ROW);
      if (recent.length === MAX_FAILURES_IN_A_ROW && recent.every((d) => d.status !== 'done')) {
        throw new Error(
          `${existing.name} hasn't finished any of its last ${MAX_FAILURES_IN_A_ROW} tasks. Stop and ask the person how to go on.`,
        );
      }
    }

    const goalId = this.goalId(lead.id);
    const goalTasks = repos.delegations.list({ goalId });
    if (goalTasks.length >= MAX_TASKS_PER_GOAL) {
      throw new Error(
        `This goal has had ${MAX_TASKS_PER_GOAL} tasks already. Stop here: report back to the person and ask before handing out more.`,
      );
    }
    const onGoal = new Set(goalTasks.map((d) => d.workerAgentId));
    if (!(existing && onGoal.has(existing.id)) && onGoal.size >= MAX_AGENTS_PER_GOAL) {
      throw new Error(
        `${MAX_AGENTS_PER_GOAL} agents are already on this goal. Give more work to one of them instead.`,
      );
    }

    let worker: Agent;
    if (existing) {
      worker = room && existing.roomId !== room.id ? await agents.move(existing.id, room.id) : existing;
    } else {
      worker = await agents.create({
        roomId: (room as Room).id,
        name: args.name?.trim() || this.freeName(),
        engine: args.engine,
      });
    }

    const d = repos.delegations.create({
      leadAgentId: lead.id,
      workerAgentId: worker.id,
      goalId,
      task: args.task,
    });
    try {
      await agents.send(
        worker.id,
        `${args.task}\n\n(From the majordomo. When you're done, end with a short summary of what you did and anything left open.)`,
        { from: MAJORDOMO_NAME },
      );
    } catch (err) {
      repos.delegations.finish(d.id, 'failed', (err as Error).message);
      throw err;
    }
    const roomName = this.roomName(worker);
    agents.note(lead.id, `Handed to ${worker.name} in ${roomName}: ${clip(args.task, 200)}`, worker.id);
    return [
      `Delegated to ${worker.name} in ${roomName}${worker.branch ? ` (branch ${worker.branch})` : ''}.`,
      `Delegation id: ${d.id}`,
      "You'll get a message here when it's done.",
    ].join('\n');
  }

  check(delegationId: string) {
    const d = this.requireDelegation(delegationId);
    const worker = this.deps.agents.get(d.workerAgentId);
    const latest = worker ? this.deps.agents.lastReply(worker.id) : null;
    return {
      status: d.status,
      task: d.task,
      agent: worker?.name ?? '(archived)',
      agentStatus: worker?.status ?? null,
      latestReply: latest ? clip(latest, 2000) : null,
    };
  }

  async collect(delegationId: string) {
    const d = this.requireDelegation(delegationId);
    const worker = this.deps.agents.get(d.workerAgentId);
    return {
      status: d.status,
      agent: worker?.name ?? '(archived)',
      answer: d.resultText ?? (worker ? this.deps.agents.lastReply(worker.id) : null),
      branch: worker?.branch ?? null,
      worktree: worker?.worktreePath ?? null,
      uncommittedFiles: worker?.worktreePath
        ? await uncommittedFiles(worker.worktreePath).catch(() => [])
        : [],
    };
  }

  async cancel(delegationId: string): Promise<string> {
    const d = this.requireDelegation(delegationId);
    if (d.status !== 'running') return `That delegation already ended (${d.status}).`;
    this.deps.repos.delegations.finish(d.id, 'cancelled', null);
    const worker = this.deps.agents.get(d.workerAgentId);
    if (worker) await this.deps.agents.interrupt(worker.id);
    return `Cancelled. ${worker?.name ?? 'The agent'} was interrupted.`;
  }

  /** A worker's turn ended: close its delegation and tell the majordomo. */
  private turnEnded(agentId: string, result: TurnResult): void {
    const { agents, repos } = this.deps;
    const worker = agents.get(agentId);
    if (!worker || worker.role === 'lead') return;
    const d = repos.delegations.list({ workerAgentId: agentId, status: 'running' })[0];
    if (!d) return;
    const reply = agents.lastReply(agentId);
    const status = result === 'success' ? 'done' : result === 'error' ? 'failed' : 'cancelled';
    repos.delegations.finish(d.id, status, reply);

    const lead = agents.get(d.leadAgentId);
    if (!lead) return;
    const what =
      status === 'done'
        ? 'finished'
        : status === 'failed'
          ? 'stopped with an error on'
          : 'was interrupted on';
    const text = [
      `${worker.name} ${what} the task (delegation ${d.id}).`,
      reply ? clip(reply, 3000) : '(No reply.)',
    ].join('\n\n');
    agents.send(lead.id, text, { from: worker.name }).catch((err: Error) => {
      agents.note(
        lead.id,
        `${worker.name} ${what} its task, but the majordomo couldn't be told: ${err.message}`,
        worker.id,
      );
    });
  }

  /** The person's latest message to the majordomo: delegations made after it share a goal. */
  private goalId(leadId: string): string {
    const msgs = this.deps.repos.messages.list(leadId);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.body.type === 'user' && !m.body.from) return m.id;
    }
    return 'none';
  }

  private workers(): Agent[] {
    return this.deps.agents.list().filter((a) => a.role !== 'lead');
  }

  private roomName(agent: Agent): string {
    return this.deps.agents.roomOf(agent)?.name ?? '(no room)';
  }

  private findRoom(ref: string): Room {
    const rooms = this.deps.rooms.list();
    const byId = rooms.find((r) => r.id === ref);
    if (byId) return byId;
    const named = rooms.filter((r) => r.name.toLowerCase() === ref.trim().toLowerCase());
    if (named.length === 1 && named[0]) return named[0];
    if (named.length > 1) throw new Error(`More than one room is called "${ref}". Use its id.`);
    throw new Error(`No room called "${ref}". Use list_rooms to see them.`);
  }

  private findWorker(ref: string): Agent {
    const workers = this.workers();
    const byId = workers.find((a) => a.id === ref);
    if (byId) return byId;
    const named = workers.filter((a) => a.name.toLowerCase() === ref.trim().toLowerCase());
    if (named.length === 1 && named[0]) return named[0];
    if (named.length > 1) throw new Error(`More than one agent is called "${ref}". Use its id.`);
    throw new Error(`No agent called "${ref}". Use list_agents to see them.`);
  }

  private freeName(): string {
    const taken = new Set(this.deps.agents.list().map((a) => a.name.toLowerCase()));
    const free = NAMES.find((n) => !taken.has(n.toLowerCase()));
    if (free) return free;
    for (let i = 2; ; i++) if (!taken.has(`helper ${i}`)) return `Helper ${i}`;
  }

  private requireDelegation(id: string): Delegation {
    const d = this.deps.repos.delegations.get(id);
    if (!d) throw new Error(`No delegation ${id}.`);
    return d;
  }
}
