// The majordomo's tools (BUILD_SPEC phase 5): see the rooms and agents, hand
// tasks to agents (creating one if needed), check on them, collect
// their answers. Every hand-off is logged in `delegations`, and when a worker's
// turn ends the majordomo gets a message, so it never has to poll.
//
// Guardrails: only the majordomo gets these tools (one level deep); it may
// answer a worker's tool prompt for the person, but never approve a plan (an
// agent asking to leave plan mode, a planner's tools, or work after a plan the
// person hasn't replied to); at most 5 agents per goal, and as many tasks
// out at once per engine as its cap (the person's setting); an agent that
// fails 3 tasks in a row needs the person.
//
// Plan first, then work (the person's way of working): `plan` asks a Claude
// and an Antigravity agent for a plan each; the majordomo compares them for the
// person. Work goes only to Claude agents, and only once the person has
// replied after a plan (or for a short, direct command). Antigravity only plans
// and researches.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  APP_SENDER,
  MAJORDOMO_NAME,
  type AgentManager,
  type OpenPermission,
  type TurnResult,
} from '../agents/agent-manager';
import type { Repos } from '../db';
import type { AppTool, EngineId } from '../engines/types';
import { AVAILABLE_ENGINES } from '../../shared/agent-events';
import type { RoomRegistry } from '../rooms/room-registry';
import { uncommittedFiles } from '../rooms/worktrees';
import type { Agent, Delegation, IssueRef, Room } from '../../shared/models';
import { senders } from '../../shared/senders';
import type { TimeKeeper } from '../time/time-keeper';

export const MAX_AGENTS_PER_GOAL = 5;
export const MAX_FAILURES_IN_A_ROW = 3;
/** Tasks per goal before the majordomo has to check with the person: stops hand-off loops. */
export const MAX_TASKS_PER_GOAL = 10;
/** How long a task waits on its agent's background work before it's reported anyway. */
export const BACKGROUND_WAIT_CAP_MS = 30 * 60_000;
/** Once its background work has ended, how long an agent has to pick up again on its own. */
export const BACKGROUND_WAKE_MS = 5_000;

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

/** A git branch name that can't be read as an option or escape the refs. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

const issueInput = z
  .object({
    id: z.string().min(1).max(40).describe('Like GRN-42.'),
    title: z.string().min(1).max(500),
    url: z.string().url().max(500),
    branch: z.string().regex(BRANCH).optional().describe("Linear's git branch name for the issue."),
  })
  .optional()
  .describe('The Linear issue this is for, from get_issue. The app keeps its time.');

const PLAN_NOTE =
  "Plan only, don't do it yet: don't edit files, run commands that change anything, or create or change anything in Linear, Harvest or GitHub. Reading code, searching and research are fine. Lay out the options, check whether each is viable and what it affects downstream, and recommend one. End with your recommended plan as a numbered list. (From the majordomo: the person chooses before any work starts.)";
const WORK_NOTE =
  "(From the majordomo. When you're done, end with a short summary of what you did and anything left open. Work you start in the background (a command, a subagent) keeps your task open until it ends, but nothing watches an outside check like CI: don't end a reply waiting on one; wait for it in your turn, or watch it in the background.)";
const json = (v: unknown) => JSON.stringify(v, null, 2);

export class LeadService {
  /** Plan groups still being handed out: not reported until all are asked. */
  private openGroups = new Set<string>();
  /** Plan groups being reported to the majordomo (or already were): never twice. */
  private reportedGroups = new Set<string>();
  /**
   * Agents being handed a task: switching branches takes a while, and a second
   * delegate meanwhile mustn't give the same agent another one.
   */
  private claimed = new Set<string>();
  /**
   * By agent: a task whose agent ended its turn with work still running in the
   * background (or just ended there). It stays open until a turn ends with
   * none left. `awaited`: it ended a turn waiting on that work, so it's owed a
   * nudge if it doesn't pick up by itself once the work ends.
   */
  private holding = new Map<
    string,
    {
      delegationId: string;
      awaited: boolean;
      nudged: boolean;
      cap: ReturnType<typeof setTimeout>;
      wake?: ReturnType<typeof setTimeout>;
    }
  >();
  /** Agents whose task was reported at the cap with work still running: what they do next is reported too. */
  private late = new Set<string>();

  constructor(
    private readonly deps: {
      agents: AgentManager;
      repos: Repos;
      rooms: RoomRegistry;
      /** Asks the person (Needs-you item + notification); resolves with the answer. */
      ask?: (agentId: string, question: string, options?: string[]) => Promise<string>;
      /** Keeps the time per issue. */
      time?: TimeKeeper;
      /** The majordomo's next reply compares plans; the person chooses after it (Needs-you). */
      plansComing?: (agentId: string, task: string) => void;
      /** Tests shorten these. */
      waitCapMs?: number;
      wakeMs?: number;
    },
  ) {
    deps.agents.onTurnEnd((agentId, result) => this.turnEnded(agentId, result));
    deps.agents.onBackgroundChange((agentId) => this.backgroundChanged(agentId));
    deps.agents.onPermissionPrompt((p) => this.promptOpened(p));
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
          'Lists the agents (not you) with their room, engine, status, git branch, the task they are on (currentTask), the last task you gave them (lastTask) and any tool permission prompts waiting on an answer (permissionPrompts). Also lists the engines agents can run on and whether each is ready.',
        input: {},
        run: async () => json({ agents: this.listAgents(), engines: this.deps.agents.engines() }),
      },
      {
        name: 'plan',
        description:
          'Asks for plans before any work: a Claude agent and an Antigravity agent in `room` each plan the task separately (idle ones there, or new ones). You get one message when both are in; compare them for the person. Nothing is changed while planning.',
        input: {
          task: z.string().min(1).max(20_000).describe('What to plan, with enough context to do it alone.'),
          room: z.string().max(200).describe('Room id or name.'),
          issue: issueInput,
        },
        run: async (a) => this.plan(a as Parameters<LeadService['plan']>[0]),
      },
      {
        name: 'delegate',
        description:
          "Hands a task to an agent. `phase: 'plan'` asks it to plan (any engine; use it for follow-up questions to the agent that planned). `phase: 'work'` (the default) has it do the work: Claude agents only, and only after the person has replied to a plan from that agent, or with `direct: true` for a short, direct command from the person. Give `agent` to use an existing one in its own room, or just `room` to create a new agent there (optionally named `name`). Agents stay in the room they were created in and never move: for another room, use an agent there or create one, and put what it needs to know in `task`. Returns a delegation id. You get a message when the agent finishes.",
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
          phase: z.enum(['plan', 'work']).optional().describe("Default 'work'."),
          issue: issueInput,
          direct: z
            .boolean()
            .optional()
            .describe('Work without a plan: only for a short, direct command from the person.'),
        },
        run: async (a) => this.delegate(a as Parameters<LeadService['delegate']>[0]),
      },
      {
        name: 'check',
        description:
          "A delegation's status, the agent's latest reply, and any tool permission prompts it waits on.",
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
        name: 'about_issue',
        description:
          "Says the person's latest message is about this Linear issue (look it up with get_issue first), so the time they spend on it counts. Call it for every message of theirs about an issue, before anything else: plan and delegate with issue do it too. Don't call it for messages about something else.",
        input: { issue: issueInput.unwrap() },
        run: async (a) => {
          const time = this.requireTime();
          time.about(a.issue as IssueRef);
          return `Noted: the person's message is about ${(a.issue as IssueRef).id}.`;
        },
      },
      {
        name: 'issue_done',
        description:
          "The Linear issue is done: when you've set it to its team's completed status, or the person says it's done. The app closes its time and returns what to log to Harvest. Work on it after this (rework) is kept and logged separately.",
        input: { issueId: z.string().min(1).max(40).describe('Like GRN-42.') },
        run: async (a) => this.requireTime().done(String(a.issueId), 'majordomo'),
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
      {
        name: 'answer_permission',
        description:
          "Answers a tool permission prompt for the person, on work you handed out to an agent in auto mode (list_agents and check show open prompts, with the auto-mode classifier's reason; onlyThePerson says why one isn't yours to answer). Allow only what is clearly part of the task the person gave; deny, or leave it to the person, when it's risky, irreversible or outside it. It refuses plans (an agent asking to go ahead with its plan, or a planner's tools), the person's own ask rules, Linear and Harvest actions, and agents set to ask the person. The agent's chat notes that you answered.",
        input: {
          requestId: z.string().min(1).max(100).describe('From the prompt in list_agents or check.'),
          allow: z.boolean(),
          reason: z.string().max(500).optional().describe('Why, for the agent and the person.'),
        },
        run: async (a) => {
          const requestId = String(a.requestId);
          const open = this.deps.agents.openPermissions().find((p) => p.requestId === requestId);
          const notYours = open && this.notYours(open);
          // Denying a planner's tool keeps it planning; anything else not yours is the person's call.
          if (
            notYours &&
            !(a.allow === false && this.planning(open.agentId) && !this.deps.agents.onlyThePerson(open))
          ) {
            throw new Error(`${notYours}: leave it to them.`);
          }
          const p = this.deps.agents.answerPermissionForPerson(
            requestId,
            Boolean(a.allow),
            a.reason as string | undefined,
          );
          return `${a.allow ? 'Allowed' : 'Denied'} ${p.agentName}'s ${p.tool}.`;
        },
      },
    ];
  }

  /** An agent's open permission prompts, for the majordomo to see or answer. */
  private openPrompts(agentId: string) {
    return this.deps.agents.openPermissions(agentId).map((p) => ({
      requestId: p.requestId,
      tool: p.tool,
      ...(p.title ? { title: p.title } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      input: clip(JSON.stringify(p.input) ?? '', 1500),
      ...((n) => (n ? { onlyThePerson: n } : {}))(this.notYours(p)),
    }));
  }

  /**
   * Why the majordomo may not answer this prompt, if so: the person's own
   * (AgentManager.onlyThePerson), a planner's (approving its tools could start
   * work before the person chose), or not on work the majordomo handed out.
   */
  private notYours(p: OpenPermission): string | undefined {
    const only = this.deps.agents.onlyThePerson(p);
    if (only) return only;
    if (this.planning(p.agentId)) {
      return `${p.agentName} is only planning, and the person hasn't chosen a plan yet, so only they answer its prompts`;
    }
    const work = this.deps.repos.delegations
      .list({ workerAgentId: p.agentId, status: 'running' })
      .some((d) => d.phase === 'work');
    if (!work) return `${p.agentName} isn't on a task you handed out, so only the person answers its prompts`;
    return undefined;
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
        permissionPrompts: this.openPrompts(a.id),
      };
    });
  }

  async delegate(args: {
    task: string;
    room?: string;
    agent?: string;
    name?: string;
    engine?: EngineId;
    phase?: Delegation['phase'];
    issue?: IssueRef;
    direct?: boolean;
    /** Set by `plan` for the agents it asks together. */
    planGroup?: string;
  }): Promise<string> {
    const { agents, repos } = this.deps;
    const phase = args.phase ?? 'work';
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo.');
    const room = args.room ? this.findRoom(args.room) : undefined;
    const existing = args.agent ? this.findWorker(args.agent) : undefined;
    if (!existing && !room) {
      throw new Error('Say which room the task is for (room), or which agent should do it (agent).');
    }
    if (existing && room && existing.roomId !== room.id) {
      throw new Error(
        `${existing.name} lives in ${this.roomName(existing)}, not ${room.name}: agents don't move between rooms. Use an agent in ${room.name} or leave out agent to create one there.`,
      );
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

    if (phase === 'work') {
      // Antigravity plans and researches; only Claude does the work.
      if (existing ? existing.engine !== 'claude' : args.engine && args.engine !== 'claude') {
        throw new Error(
          `Work goes to Claude agents only; ${existing?.name ?? 'Antigravity'} only plans and researches. Hand the work to the Claude agent that planned it.`,
        );
      }
      if (!args.direct && !(existing && this.planChosen(lead.id, existing.id, args.issue))) {
        throw new Error(
          'Work starts only once the person has seen a plan and replied: use plan first, report back, then hand the work to the Claude agent that planned it after they answer. For a short, direct command from the person, pass direct: true.',
        );
      }
    }

    // Work runs on Claude only (checked above), so a new worker for it is Claude.
    const engine = existing?.engine ?? (phase === 'work' ? 'claude' : (args.engine ?? 'claude'));
    const out = repos.delegations
      .list({ status: 'running' })
      .filter((d) => repos.agents.get(d.workerAgentId)?.engine === engine).length;
    // Running delegations per engine, up to its cap: a full Claude doesn't stop Antigravity planning.
    const cap = agents.cap(engine);
    if (out >= cap) {
      throw new Error(
        `${cap} ${this.engineName(engine)} task${cap === 1 ? ' is' : 's are'} already out. Wait for one to finish (you'll get a message), or cancel one.`,
      );
    }

    if (existing) {
      if (agents.isBusy(existing.id) || this.occupied(existing.id) || this.claimed.has(existing.id)) {
        throw new Error(`${existing.name} is busy with something else. Pick another agent, or wait.`);
      }
      if (this.struggling(existing.id)) {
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

    // Handing out a task for an issue answers the person's message about it.
    if (args.issue) this.deps.time?.about(args.issue);
    if (existing) this.claimed.add(existing.id);
    try {
      return await this.handOver(args, { phase, engine, lead, room, existing, goalId });
    } finally {
      if (existing) this.claimed.delete(existing.id);
    }
  }

  private async handOver(
    args: Parameters<LeadService['delegate']>[0],
    ctx: {
      phase: Delegation['phase'];
      engine: EngineId;
      lead: Agent;
      room?: Room;
      existing?: Agent;
      goalId: string;
    },
  ): Promise<string> {
    const { agents, repos } = this.deps;
    const { phase, engine, lead, room, existing, goalId } = ctx;
    let worker: Agent =
      existing ??
      (await agents.create({
        roomId: (room as Room).id,
        name: args.name?.trim() || this.freeName(),
        engine,
      }));
    // Work on an issue happens on Linear's branch for it.
    let branchNote = '';
    if (phase === 'work' && args.issue?.branch && worker.branch !== args.issue.branch) {
      worker = await agents.useBranch(worker.id, args.issue.branch);
      if (worker.branch === args.issue.branch) {
        branchNote = `\n\nYour worktree is now on the branch "${worker.branch}", Linear's branch for ${args.issue.id}.`;
      }
    }

    // A new task: what it says from here belongs to that, not to one reported at the cap.
    this.late.delete(worker.id);
    const d = repos.delegations.create({
      leadAgentId: lead.id,
      workerAgentId: worker.id,
      goalId,
      task: args.task,
      phase,
      planGroup: args.planGroup,
      issue: args.issue,
    });
    try {
      await agents.send(
        worker.id,
        `${args.task}${branchNote}\n\n${phase === 'plan' ? PLAN_NOTE : WORK_NOTE}`,
        {
          from: MAJORDOMO_NAME,
        },
      );
    } catch (err) {
      // It never got going: the majordomo hears from this throw.
      repos.delegations.finish(d.id, 'failed', (err as Error).message);
      repos.delegations.markReported([d.id], Date.now());
      throw err;
    }
    const roomName = this.roomName(worker);
    agents.note(
      lead.id,
      `${phase === 'plan' ? 'Asked for a plan from' : 'Handed to'} ${worker.name} in ${roomName}: ${clip(args.task, 200)}`,
      worker.id,
    );
    return [
      `${phase === 'plan' ? 'Asked for a plan from' : 'Delegated to'} ${worker.name} (${this.engineName(worker.engine)}) in ${roomName}${worker.branch ? ` (branch ${worker.branch})` : ''}.`,
      `Delegation id: ${d.id}`,
      // Linear is only reachable through the majordomo's connector, so the app can only remind it.
      phase === 'work' && args.issue
        ? `If ${args.issue.id} hasn't started in Linear yet, set it to its team's in-progress status now.`
        : '',
      "You'll get a message here when it's done.",
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Asks a Claude and an Antigravity agent in the room to plan the task, each
   * on its own. Prefers idle agents already there (one that planned this issue
   * before first), else new ones.
   */
  async plan(args: { task: string; room: string; issue?: IssueRef }): Promise<string> {
    const room = this.findRoom(args.room);
    const planGroup = randomUUID();
    const out: string[] = [];
    let asked = 0;
    // Until every agent is asked, a fast (or failed) first plan mustn't look like the whole group.
    this.openGroups.add(planGroup);
    try {
      await this.askAll(args, room, planGroup, out, () => asked++);
    } finally {
      this.openGroups.delete(planGroup);
    }
    // Nothing asked: this throw is the whole answer, without a "plans are in" too.
    if (!asked) throw new Error(out.join('\n'));
    const group = this.deps.repos.delegations.group(planGroup);
    if (group.length && group.every((g) => g.status !== 'running')) this.report(group.at(-1)!.id);
    out.push(asked > 1 ? "You'll get one message when all the plans are in." : '');
    return out.filter(Boolean).join('\n\n');
  }

  private async askAll(
    args: { task: string; issue?: IssueRef },
    room: Room,
    planGroup: string,
    out: string[],
    asked: () => void,
  ): Promise<void> {
    for (const engine of AVAILABLE_ENGINES) {
      const ready = this.deps.agents.engines().find((e) => e.id === engine);
      if (!ready?.ready) {
        out.push(
          `${ready?.name ?? engine} isn't ready (${ready?.detail ?? 'not set up'}), so it isn't planning.`,
        );
        continue;
      }
      const agent = this.idleIn(room, engine, args.issue);
      try {
        out.push(
          await this.delegate({
            task: args.task,
            ...(agent ? { agent: agent.id } : { room: room.id, engine }),
            phase: 'plan',
            issue: args.issue,
            planGroup,
          }),
        );
        asked();
      } catch (err) {
        out.push(`${ready.name} couldn't be asked: ${(err as Error).message}`);
      }
    }
  }

  /** It hasn't finished any of its last few tasks: the person should look before it gets more. */
  private struggling(agentId: string): boolean {
    const recent = this.deps.repos.delegations
      .list({ workerAgentId: agentId })
      .slice(0, MAX_FAILURES_IN_A_ROW);
    return recent.length === MAX_FAILURES_IN_A_ROW && recent.every((d) => d.status !== 'done');
  }

  /** An idle agent of that engine in the room: one that worked on the issue before, if any. */
  private idleIn(room: Room, engine: EngineId, issue?: IssueRef): Agent | undefined {
    const idle = this.workers().filter(
      (a) =>
        a.roomId === room.id &&
        a.engine === engine &&
        !this.deps.agents.isBusy(a.id) &&
        !this.occupied(a.id) &&
        !this.claimed.has(a.id) &&
        !this.deps.agents.isInTerminal(a.id) &&
        !this.struggling(a.id),
    );
    if (issue) {
      const known = idle.find((a) =>
        this.deps.repos.delegations.list({ workerAgentId: a.id }).some((d) => d.issue?.id === issue.id),
      );
      if (known) return known;
    }
    return idle[0];
  }

  /**
   * The person has written to the majordomo since its reply about this agent's
   * latest plan (for a plan group, the comparison of all of them) ended, so
   * they could have read it: a message typed while it was still writing
   * doesn't count. Only a message they typed counts: an ask_papa answer may be
   * about something else (like which Harvest project). A plan for a different
   * issue doesn't count.
   */
  private planChosen(leadId: string, workerId: string, issue?: IssueRef): boolean {
    const { repos } = this.deps;
    const planned = repos.delegations.list({ workerAgentId: workerId }).find((d) => d.phase === 'plan');
    if (planned?.status !== 'done') return false;
    if (issue && planned.issue && planned.issue.id !== issue.id) return false;
    const group = planned.planGroup ? repos.delegations.group(planned.planGroup) : [planned];
    if (group.some((g) => g.reportedAt === null)) return false;
    const reached = Math.max(...group.map((g) => g.reportedAt ?? Infinity));
    // In transcript order, not by time: a report can arrive in the same
    // millisecond the reply before it ends. It always starts a reply of its own
    // (it waits in the majordomo's queue until it's free).
    const msgs = repos.messages.list(leadId);
    const report = msgs.findLastIndex(
      (m) => m.body.type === 'user' && Boolean(m.body.from) && m.createdAt <= reached,
    );
    const replied = msgs.findIndex((m, i) => i > report && m.body.type === 'turn_end');
    if (report < 0 || replied < 0) return false;
    const shown = msgs[replied]!.createdAt;
    // Written after it was shown: one queued while it was still writing arrives later, but doesn't count.
    return msgs
      .slice(replied + 1)
      .some((m) => m.body.type === 'user' && !m.body.from && (m.body.queuedAt ?? m.createdAt) >= shown);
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
      // The task stays open while these run.
      backgroundWork: worker ? this.deps.agents.backgroundTasks(worker.id).map((t) => t.description) : [],
      permissionPrompts: worker ? this.openPrompts(worker.id) : [],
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
    this.letGo(d.workerAgentId);
    this.deps.repos.delegations.finish(d.id, 'cancelled', null);
    // A plan group may have been waiting on it. Before the interrupt is awaited,
    // so another plan ending meanwhile can't report too.
    this.report(d.id, { quiet: !d.planGroup });
    const worker = this.deps.agents.get(d.workerAgentId);
    if (worker) await this.deps.agents.interrupt(worker.id);
    return `Cancelled. ${worker?.name ?? 'The agent'} was interrupted.`;
  }

  /** The agent is on a plan you handed it: approving its tools could start work before the person chose. */
  private planning(agentId: string): boolean {
    return this.deps.repos.delegations
      .list({ workerAgentId: agentId, status: 'running' })
      .some((d) => d.phase === 'plan');
  }

  /**
   * A worker on a task you handed out waits on a tool prompt the majordomo
   * may answer: tell it. Others wait for the person (see notYours).
   */
  private promptOpened(p: OpenPermission): void {
    const { agents, repos } = this.deps;
    if (this.notYours(p)) return;
    const d = repos.delegations.list({ workerAgentId: p.agentId, status: 'running' })[0];
    const lead = d && agents.get(d.leadAgentId);
    if (!d || !lead) return;
    const text = [
      `${p.agentName} is waiting on a tool permission prompt in delegation ${d.id}: ${p.title ?? p.tool}.`,
      p.reason ? `Why auto mode asks: ${p.reason}` : '',
      `Request id: ${p.requestId}. Input: ${clip(JSON.stringify(p.input) ?? '', 1500)}`,
      'Answer it with answer_permission if it clearly belongs to the task the person gave; otherwise leave it to the person and say so.',
    ]
      .filter(Boolean)
      .join('\n');
    agents.send(lead.id, text, { from: p.agentName, fromAgentIds: [p.agentId] }).catch(() => undefined);
  }

  /** A worker's turn ended: close its delegation and tell the majordomo. */
  private turnEnded(agentId: string, result: TurnResult): void {
    const { agents, repos } = this.deps;
    const worker = agents.get(agentId);
    if (!worker || worker.role === 'lead') return;
    const d = repos.delegations.list({ workerAgentId: agentId, status: 'running' })[0];
    if (!d) {
      this.followedUp(worker, result);
      return;
    }
    // Work it left running, or that ended as the turn did: the engine starts a turn about it.
    if (
      result === 'success' &&
      (agents.backgroundTasks(agentId).length || agents.endedBackground(agentId).length)
    ) {
      this.hold(d, worker);
      return;
    }
    const status = result === 'success' ? 'done' : result === 'error' ? 'failed' : 'cancelled';
    this.close(d, status);
  }

  private close(d: Delegation, status: Exclude<Delegation['status'], 'running'>, after = ''): void {
    this.letGo(d.workerAgentId);
    const reply = this.deps.agents.lastReply(d.workerAgentId);
    this.deps.repos.delegations.finish(d.id, status, reply || after ? `${reply ?? ''}${after}` : null);
    this.report(d.id);
  }

  /** Keeps the task open while its agent's background work runs, up to the cap. */
  private hold(d: Delegation, worker: Agent): void {
    const { agents } = this.deps;
    const tasks = agents.backgroundTasks(worker.id);
    const held = this.holding.get(worker.id);
    if (held) {
      held.awaited ||= tasks.length > 0;
    } else {
      const cap = setTimeout(() => this.capReached(worker.id), this.deps.waitCapMs ?? BACKGROUND_WAIT_CAP_MS);
      cap.unref?.();
      this.holding.set(worker.id, { delegationId: d.id, awaited: tasks.length > 0, nudged: false, cap });
      const lead = agents.get(d.leadAgentId);
      if (lead && tasks.length) {
        agents.note(
          lead.id,
          `${worker.name} is waiting on work it runs in the background: ${tasks.map((t) => t.description).join('; ')}. Its task stays open until that ends.`,
          worker.id,
        );
      }
    }
    this.backgroundChanged(worker.id);
  }

  /** Waiting on background work, or its task still open while it picks up again. */
  private occupied(agentId: string): boolean {
    return this.deps.agents.isWaiting(agentId) || this.holding.has(agentId);
  }

  private letGo(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held) return;
    clearTimeout(held.cap);
    if (held.wake) clearTimeout(held.wake);
    this.holding.delete(agentId);
  }

  /**
   * Its background work changed. Once none is left and no turn is under way,
   * the agent gets a few seconds to pick up on its own (Claude starts a turn
   * about finished work by itself) before wakeUp steps in.
   */
  private backgroundChanged(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held) return;
    const { agents } = this.deps;
    if (agents.isBusy(agentId) || agents.backgroundTasks(agentId).length) {
      if (held.wake) clearTimeout(held.wake);
      held.wake = undefined;
      return;
    }
    if (held.wake) return;
    held.wake = setTimeout(() => this.wakeUp(agentId), this.deps.wakeMs ?? BACKGROUND_WAKE_MS);
    held.wake.unref?.();
  }

  /**
   * Its background work ended and it didn't pick up. If it was waiting on that
   * work, it's told once; otherwise (or if it already was) its last reply stands.
   */
  private wakeUp(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held) return;
    held.wake = undefined;
    const { agents, repos } = this.deps;
    // Closing: the next start ends every open task.
    if (agents.isClosing()) return;
    // A turn of its own (whose end decides) or new background work.
    if (agents.isBusy(agentId) || agents.backgroundTasks(agentId).length) return;
    const d = repos.delegations.get(held.delegationId);
    if (!d || d.status !== 'running') {
      this.letGo(agentId);
      return;
    }
    // Archived meanwhile: nothing more will come.
    if (!agents.get(agentId)) {
      this.close(d, 'cancelled');
      return;
    }
    if (held.awaited && !held.nudged) {
      held.nudged = true;
      const ended = agents.endedBackground(agentId);
      agents
        .send(
          agentId,
          `The work you ran in the background has ended${ended.length ? `: ${ended.join('; ')}` : ''}. Carry on with your task, or if it's done, reply with your result.`,
          { from: APP_SENDER },
        )
        // It can't be told: what it said last is all there is.
        .catch(() => this.close(d, 'done'));
      return;
    }
    this.close(d, 'done');
  }

  /** Still waiting at the cap: the majordomo hears now, with what's still running, and later of what follows. */
  private capReached(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held || this.deps.agents.isClosing()) return;
    const d = this.deps.repos.delegations.get(held.delegationId);
    if (!d || d.status !== 'running') {
      this.letGo(agentId);
      return;
    }
    const still = this.deps.agents.backgroundTasks(agentId).map((t) => t.description);
    if (still.length) this.late.add(agentId);
    const minutes = Math.round((this.deps.waitCapMs ?? BACKGROUND_WAIT_CAP_MS) / 60_000);
    this.close(
      d,
      'done',
      still.length
        ? `\n\n(Reported after ${minutes} minutes of waiting. Still running in the background: ${still.join('; ')}. If it picks up again, you'll hear what it says.)`
        : `\n\n(Reported after ${minutes} minutes of waiting.)`,
    );
  }

  /** A turn of an agent whose task was reported at the cap: the majordomo hears what it said. */
  private followedUp(worker: Agent, result: TurnResult): void {
    if (!this.late.has(worker.id)) return;
    const { agents } = this.deps;
    if (result === 'success' && agents.backgroundTasks(worker.id).length) return;
    this.late.delete(worker.id);
    // Interrupted or failed: nothing to pass on.
    if (result !== 'success') return;
    const lead = agents.lead();
    if (!lead) return;
    agents
      .send(
        lead.id,
        `${worker.name} picked up again after its task was reported:\n\n${clip(agents.lastReply(worker.id) ?? '(No reply.)', 3000)}`,
        { from: worker.name, fromAgentIds: [worker.id] },
      )
      .catch(() => undefined);
  }

  /**
   * Tells the majordomo a delegation ended: its answer, or for a plan group,
   * every plan once the last is in. `quiet` (a task the majordomo cancelled
   * itself) sends nothing.
   */
  private report(delegationId: string, opts: { quiet?: boolean } = {}): void {
    const { agents, repos } = this.deps;
    const d = repos.delegations.get(delegationId);
    if (!d) return;
    const lead = agents.get(d.leadAgentId);
    if (!lead) return;
    const worker = agents.get(d.workerAgentId);
    const from = worker?.name ?? 'An agent';
    const what = (s: Delegation['status']) =>
      s === 'done' ? 'finished' : s === 'failed' ? 'stopped with an error on' : 'was interrupted on';

    let parts: string[] = [];
    let ended: Delegation[];
    // A group's report holds every plan, so it's from all of them, not just the last to finish.
    let sender = from;
    if (d.planGroup) {
      if (this.openGroups.has(d.planGroup) || this.reportedGroups.has(d.planGroup)) return;
      ended = repos.delegations.group(d.planGroup);
      if (ended.some((g) => g.status === 'running')) {
        const how = d.status === 'done' ? 'is in' : `ended (${d.status})`;
        agents.note(lead.id, `${from}'s plan ${how}; waiting for the others.`, d.workerAgentId);
        return;
      }
      this.reportedGroups.add(d.planGroup);
      sender = senders(ended.flatMap((g) => agents.get(g.workerAgentId)?.name ?? []));
      parts = [
        `The plans are in for: ${clip(d.task, 300)}`,
        ...ended.map((g) => {
          const who = agents.get(g.workerAgentId);
          const name = who ? `${this.engineName(who.engine)}: ${who.name}` : 'An archived agent';
          const body =
            g.status === 'done' ? (g.resultText ?? '(No reply.)') : `(It ${what(g.status)} the plan.)`;
          return `## ${name} (delegation ${g.id})\n\n${clip(body, 6000)}`;
        }),
        'Compare them for the person now, as your instructions say, then wait for their decision.',
      ];
    } else {
      ended = [d];
      if (!opts.quiet) {
        parts = [
          `${from} ${what(d.status)} the ${d.phase === 'plan' ? 'plan' : 'task'} (delegation ${d.id}).`,
          d.resultText ? clip(d.resultText, 3000) : '(No reply.)',
        ];
      }
    }

    const ids = ended.map((e) => e.id);
    if (!parts.length) {
      repos.delegations.markReported(ids, Date.now());
      return;
    }
    agents
      .send(lead.id, parts.join('\n\n'), {
        from: sender,
        // The chat adds each one's room from these, as it is when shown.
        fromAgentIds: [...new Set(ended.map((e) => e.workerAgentId))],
        // When it's delivered (not when it's queued): the person reads about these
        // issues next, and the majordomo's reply to it is about them.
        onDeliver: () => {
          for (const e of ended) if (e.issue) this.deps.time?.waitsOnPerson(e.issue);
          // Reports queue, so the reply this starts is the comparison.
          if (d.planGroup) this.deps.plansComing?.(lead.id, d.task);
        },
      })
      .then(() => repos.delegations.markReported(ids, Date.now()))
      .catch((err: Error) => {
        if (d.planGroup) this.reportedGroups.delete(d.planGroup);
        // Closing: it's sent again on the next start, so there's nothing to say now.
        if (agents.isClosing()) return;
        agents.note(
          lead.id,
          d.planGroup
            ? `The plans from ${sender} are in, but the majordomo couldn't be told: ${err.message}`
            : `${from} ${what(d.status)} its task, but the majordomo couldn't be told: ${err.message}`,
          d.workerAgentId,
        );
      });
  }

  /**
   * Plans whose report never reached the majordomo (the app quit, or sending
   * failed): sends them again, so the person can still choose.
   */
  resendLostPlans(): void {
    const { agents, repos } = this.deps;
    if (!agents.lead()) return;
    const lostPlans = repos.delegations
      .list()
      .filter((d) => d.phase === 'plan' && d.status !== 'running' && d.reportedAt === null);
    const seen = new Set<string>();
    for (const d of lostPlans) {
      const key = d.planGroup ?? d.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const group = d.planGroup ? repos.delegations.group(d.planGroup) : [d];
      if (group.every((g) => g.status !== 'running')) this.report(d.id);
    }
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

  private requireTime(): TimeKeeper {
    if (!this.deps.time) throw new Error("The app isn't keeping time here.");
    return this.deps.time;
  }

  private requireDelegation(id: string): Delegation {
    const d = this.deps.repos.delegations.get(id);
    if (!d) throw new Error(`No delegation ${id}.`);
    return d;
  }
}
