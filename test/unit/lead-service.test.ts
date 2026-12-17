import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { AGENT_NAMES } from '../../src/core/agents/names';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import type { DevServerService } from '../../src/core/dev/dev-servers';
import { LeadService, RESUME_RETRY_MS, resetsIn } from '../../src/core/lead/lead-service';
import { DEFAULT_ENGINE_CAP } from '../../src/shared/settings';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type {
  Agent,
  ChatMessage,
  Decision,
  IssueRef,
  MessageBody,
  NeedsYouItem,
  Room,
} from '../../src/shared/models';
import type { MessageAbout, TimeKeeper } from '../../src/core/time/time-keeper';
import type { UsageLimit } from '../../src/core/engines/types';
import { AntigravityEngine } from '../../src/core/engines/antigravity/engine';
import { fakeAcpAgent } from '../fakes/fake-acp-agent';
import { FAKE_PROMPTS, FAKE_QUESTIONS, FAKE_REVIEWER, FAKE_SERVER, FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';
import { toolCall } from '../fakes/tool-call';
import { fakeNameModel, madeUpName } from '../fakes/fake-names';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('LeadService (the majordomo’s tools)', () => {
  let dir: string;
  let repos: Repos;
  let engine: FakeEngine;
  let agents: AgentManager;
  let lead: LeadService;
  let majordomo: Agent;
  let workshop: Room;
  let loginOk: boolean;
  let garden: Room;
  /** How often background work is checked on (a task waiting on it is reported at the first); tests shorten it. */
  let checkEveryMs: number;
  let wakeMs: number;
  /** The engine's usage limits, as the status bar has them. */
  let limits: UsageLimit[];
  /** The issue as Linear has it now, for a task's message: none unless a test says. */
  let issueBrief: (issueId: string) => Promise<string | null>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-lead-'));
    mkdirSync(join(dir, 'workshop'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    engine = new FakeEngine();
    loginOk = true;
    const rooms = new RoomRegistry(repos.rooms);
    workshop = rooms.createWorkspaceRoom({ path: join(dir, 'workshop'), name: 'Workshop' });
    garden = rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: { claude: engine },
      loginStatus: () => ({ ok: loginOk, detail: loginOk ? 'ok' : 'logged out' }),
      leadDir: join(dir, 'majordomo'),
      names: { ask: fakeNameModel().ask, size: 2 },
    });
    checkEveryMs = 60_000;
    wakeMs = 30;
    limits = [];
    issueBrief = async () => null;
    lead = new LeadService({
      agents,
      repos,
      rooms,
      limits: () => limits,
      issueBrief: (id) => issueBrief(id),
      get checkEveryMs() {
        return checkEveryMs;
      },
      get wakeMs() {
        return wakeMs;
      },
    });
    agents.setLeadTools(() => lead.tools());
    majordomo = agents.ensureLead();
  });

  afterEach(async () => {
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const transcript = (id: string): MessageBody[] => repos.messages.list(id).map((m) => m.body);
  const delegationId = (out: string) => /Delegation id: (\S+)/.exec(out)?.[1] as string;

  it('gives only the majordomo its tools', async () => {
    const pip = await agents.create({ roomId: workshop.id, name: 'Pip' });
    await agents.send(pip.id, PROMPTS.hello);
    await agents.send(majordomo.id, PROMPTS.hello);
    const workerStart = engine.started.find((s) => s.agentId === pip.id);
    const leadStart = engine.started.find((s) => s.agentId === majordomo.id);
    expect(workerStart?.appTools).toBeUndefined();
    expect(leadStart?.appTools?.map((t) => t.name)).toEqual([
      'list_rooms',
      'list_queue',
      'start_queued',
      'move_queued',
      'release_issue',
      'drop_queued',
      'list_agents',
      'plan',
      'delegate',
      'check',
      'collect',
      'read_chat',
      'cancel',
      'pause_task',
      'resume_task',
      'add_to_task',
      'release_tasks',
      'stop_background',
      'about_issue',
      'issue_done',
      'ask_papa',
      'tell_papa',
      'answer_permission',
      'pass_on_answer',
    ]);
  });

  it('starts an agent on a fresh session, with a recap, for another issue, and resumes otherwise', async () => {
    const issue = (n: number) => ({
      id: `ME-${n}`,
      title: `Issue ${n}`,
      url: `https://linear.app/x/issue/ME-${n}`,
    });
    let pip: Agent | undefined;
    const run = async (issueN?: number) => {
      const who = pip ? { agent: pip.id } : { room: 'Garden', name: 'Pip' };
      const out = await lead.delegate({
        direct: true,
        ...who,
        task: PROMPTS.hello,
        issue: issueN ? issue(issueN) : undefined,
      });
      pip = agents.list().find((a) => a.name === 'Pip');
      await until(() => lead.check(delegationId(out)).status === 'done');
      return engine.started.filter((s) => s.agentId === pip!.id).at(-1)!;
    };
    await run(1);
    const first = repos.agents.get(pip!.id)!.sessionId;

    // More work on the same issue, then work with no issue: the same session.
    await agents.stop(pip!.id);
    expect((await run(1)).resumeSessionId).toBe(first);
    await agents.stop(pip!.id);
    expect((await run()).resumeSessionId).toBe(first);

    // Another issue, with the session still running: it's stopped, and a fresh one starts.
    const starts = engine.started.length;
    const fresh = await run(2);
    expect(engine.started).toHaveLength(starts + 1);
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.systemPromptAppend).toContain(
      "This task is for ME-2, another issue than your earlier session's, so it starts a fresh session.",
    );
    expect(fresh.systemPromptAppend).toContain('You: pong');
    // The recap is what came before: the new task is its first message, not part of the recap.
    expect(fresh.systemPromptAppend?.split('Majordomo: ')).toHaveLength(4);
    expect(repos.agents.get(pip!.id)!.sessionId).not.toBe(first);
  });

  it('shows open tool prompts, and answers them for the person, but never a plan', async () => {
    const answer = (args: Record<string, unknown>) =>
      lead
        .tools()
        .find((t) => t.name === 'answer_permission')!
        .run(args, toolCall());
    const out = await lead.delegate({ direct: true, room: 'Garden', name: 'Pip', task: PROMPTS.toolAllow });
    await until(() => lead.listAgents()[0]?.permissionPrompts.length === 1);
    const [prompt] = lead.listAgents()[0]!.permissionPrompts;
    expect(prompt).toMatchObject({ tool: 'Bash', reason: 'Creates a folder outside the task' });
    // The majordomo hears about it, from the agent.
    await until(() =>
      repos.messages
        .list(majordomo.id)
        .some(
          (m) =>
            m.body.type === 'user' &&
            m.body.from === 'Pip' &&
            m.body.fromAgentIds?.length === 1 &&
            m.body.text.includes(prompt!.requestId),
        ),
    );
    expect(lead.check(delegationId(out)).permissionPrompts).toEqual([prompt]);
    await expect(
      answer({ requestId: prompt!.requestId, allow: true, reason: 'Part of the task' }),
    ).resolves.toBe("Allowed Pip's Bash.");
    await until(() => lead.check(delegationId(out)).status === 'done');
    const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
    expect(transcript(pip.id)).toContainEqual({
      type: 'note',
      text: 'Majordomo allowed Bash for you: Part of the task',
    });

    await agents.send(pip.id, FAKE_PROMPTS.planApproval);
    await until(() => lead.listAgents()[0]?.permissionPrompts.length === 1);
    const [plan] = lead.listAgents()[0]!.permissionPrompts;
    expect(plan).toMatchObject({
      tool: 'ExitPlanMode',
      onlyThePerson: expect.stringMatching(/only the person can approve a plan/),
    });
    await expect(answer({ requestId: plan!.requestId, allow: true })).rejects.toThrow(
      /only the person can approve a plan/,
    );
    expect(agents.openPermissions(pip.id)).toHaveLength(1);
  });

  it('leaves prompts on agents it didn’t hand work to for the person, without telling the majordomo', async () => {
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    await agents.send(pip.id, PROMPTS.toolAllow);
    await until(() => lead.listAgents()[0]?.permissionPrompts.length === 1);
    const [prompt] = lead.listAgents()[0]!.permissionPrompts;
    expect(prompt!.onlyThePerson).toMatch(/isn't on a task you handed out/);
    await expect(
      lead
        .tools()
        .find((t) => t.name === 'answer_permission')!
        .run({ requestId: prompt!.requestId, allow: true }, toolCall()),
    ).rejects.toThrow(/isn't on a task you handed out/);
    expect(
      repos.messages.list(majordomo.id).some((m) => m.body.type === 'user' && m.body.from === 'Pip'),
    ).toBe(false);
  });

  it.each([
    ['plan', /only planning/],
    ['ask', /only answering a question/],
  ] as const)('never approves the tools of a %s, and doesn’t ask the majordomo to', async (phase, why) => {
    const answer = (args: Record<string, unknown>) =>
      lead
        .tools()
        .find((t) => t.name === 'answer_permission')!
        .run(args, toolCall());
    const out = await lead.delegate({ phase, room: 'Garden', name: 'Pip', task: PROMPTS.toolAllow });
    await until(() => lead.listAgents()[0]?.permissionPrompts.length === 1);
    // Running: list_agents gives its delegation id.
    expect(lead.listAgents()[0]?.runningDelegationId).toBe(delegationId(out));
    const [prompt] = lead.listAgents()[0]!.permissionPrompts;
    await expect(answer({ requestId: prompt!.requestId, allow: true })).rejects.toThrow(why);
    expect(
      repos.messages.list(majordomo.id).some((m) => m.body.type === 'user' && m.body.from === 'Pip'),
    ).toBe(false);
    // Denying stays possible.
    await expect(answer({ requestId: prompt!.requestId, allow: false })).resolves.toBe("Denied Pip's Bash.");
  });

  it.each(['work', 'plan'] as const)(
    'tells the majordomo a %s agent’s questions, and passes on only the person’s own answer',
    async (phase) => {
      const pass = (args: Record<string, unknown>) =>
        lead
          .tools()
          .find((t) => t.name === 'pass_on_answer')!
          .run(args, toolCall());
      const said = async (text: string, from?: string) => {
        repos.messages.add(majordomo.id, { type: 'user', text, ...(from ? { from } : {}) });
        await new Promise((r) => setTimeout(r, 5));
      };
      await said('Earlier: use MySQL');
      await said('Fix the export, and use Postgres');
      const out = await lead.delegate({
        phase,
        ...(phase === 'work' ? { direct: true } : {}),
        room: 'Garden',
        name: 'Pip',
        task: FAKE_PROMPTS.question,
      });
      await until(() => lead.listAgents()[0]?.permissionPrompts.length === 1);
      const [prompt] = lead.listAgents()[0]!.permissionPrompts;
      expect(prompt).toMatchObject({ tool: 'AskUserQuestion', questions: FAKE_QUESTIONS });
      expect(prompt).not.toHaveProperty('onlyThePerson');
      expect(lead.check(delegationId(out)).permissionPrompts).toEqual([prompt]);
      // The majordomo hears the questions as they're asked, from the agent.
      await until(() =>
        repos.messages
          .list(majordomo.id)
          .some(
            (m) =>
              m.body.type === 'user' &&
              m.body.from === 'Pip' &&
              m.body.text.includes(prompt!.requestId) &&
              m.body.text.includes('Which database?') &&
              m.body.text.includes('"Postgres" (The usual)'),
          ),
      );
      const requestId = prompt!.requestId;
      await expect(
        lead
          .tools()
          .find((t) => t.name === 'answer_permission')!
          .run({ requestId, allow: true }, toolCall()),
      ).rejects.toThrow(/pass_on_answer/);

      const refused = (quote: string, answers: string[], why: RegExp) =>
        expect(pass({ requestId, answers, quote })).rejects.toThrow(why);
      // Only from the message that led to the task on.
      await refused('use MySQL', ['SQLite', 'Lint'], /didn't write/);
      // Whole words only.
      await refused('Postgre', ['Postgres', 'Lint'], /didn't write/);
      // The quote has to give every answer.
      await refused('use Postgres', ['Postgres', 'Lint'], /isn't in your quote/);
      // An agent's report quoting the person isn't the person.
      await said('They said: run the lint', 'Pip');
      await refused('run the lint', ['Postgres', 'Lint'], /didn't write/);
      await said('Postgres, and run the lint and the e2e suite please');
      // Words from two messages aren't one quote.
      await refused('use Postgres Postgres, and run', ['Postgres', 'Lint'], /didn't write/);
      await refused('Postgres, and run the lint', ['Postgres', 'Lint, deploy it'], /isn't in your quote/);
      await expect(
        pass({
          requestId,
          answers: ['Postgres', 'Lint, the e2e suite'],
          quote: 'Postgres, and run the lint and the e2e suite',
        }),
      ).resolves.toBe("Passed the person's answer on to Pip.");
      const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
      await until(() =>
        transcript(pip.id).some(
          (b) =>
            b.type === 'assistant' &&
            b.text === 'Told: {"Which database?":"Postgres","Which checks?":"Lint, the e2e suite"}',
        ),
      );
      expect(transcript(pip.id)).toContainEqual({
        type: 'note',
        text: 'Majordomo passed on your answer: “Postgres, and run the lint and the e2e suite”',
      });
    },
  );

  it('creates an agent for a task, and tells the majordomo when it’s done', async () => {
    const out = await lead.delegate({ direct: true, room: 'garden', task: 'Water the plants' });
    expect(out).toContain('Delegated to Pip (Fake engine) in Garden');
    const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
    expect(pip.roomId).toBe(garden.id);
    expect(transcript(pip.id)[0]).toMatchObject({
      type: 'user',
      from: 'Majordomo',
      text: expect.stringContaining('Water the plants'),
    });

    // The worker's reply comes back to the majordomo as a message from it.
    await until(() => transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Pip'));
    const report = transcript(majordomo.id).find((b) => b.type === 'user' && b.from === 'Pip');
    expect(report).toMatchObject({
      text: expect.stringContaining('Pip finished the task'),
      fromAgentIds: [pip.id],
    });
    // The majordomo's own task to it names no agent: its card says just "Majordomo".
    expect(transcript(pip.id)[0]).not.toHaveProperty('fromAgentIds');
    expect(transcript(majordomo.id)).toContainEqual(
      expect.objectContaining({ type: 'note', agentId: pip.id }),
    );

    const id = delegationId(out);
    expect(lead.check(id)).toMatchObject({ status: 'done', agent: 'Pip' });
    // Reported already: collect leaves the answer out unless asked for it.
    await until(() => repos.delegations.get(id)?.reportedAt !== null);
    const collected = await lead.collect(id);
    expect(collected.answer).not.toContain('Water the plants');
    expect(collected).toMatchObject({ status: 'done', agent: 'Pip', branch: null });
    expect((await lead.collect(id, { full: true })).answer).toContain('Water the plants');
    expect(lead.listAgents()).toEqual([
      expect.objectContaining({
        name: 'Pip',
        room: 'Garden',
        task: 'Water the plants',
        runningDelegationId: null,
      }),
    ]);
  });

  it('gives agents made at once for two hand-outs different names', async () => {
    // That create holds a name while its worktree is made is tested in worktrees.test.ts.
    await Promise.all([
      lead.delegate({ direct: true, room: 'garden', task: 'Water the plants' }),
      lead.delegate({ direct: true, room: 'garden', task: 'Rake the leaves' }),
    ]);
    expect(
      lead
        .listAgents()
        .map((a) => a.name)
        .sort(),
    ).toEqual(['Moss', 'Pip']);
  });

  it('shows the majordomo only the start of a task it wrote', async () => {
    const task = `Water the plants. ${'Then the next bed. '.repeat(20)}`;
    const out = await lead.delegate({ direct: true, room: 'garden', task });
    await until(() => lead.check(delegationId(out)).status === 'done');
    const gist = `${task.slice(0, 200)}…`;
    expect(lead.listAgents()[0]?.task).toBe(gist);
    expect(lead.check(delegationId(out)).task).toBe(gist);
  });

  it("tells the agent, and the majordomo to pass on, when its branch couldn't come from the remote", async () => {
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const note = "The remote couldn't be reached (offline), so me-9-x is the remote's copy as last fetched.";
    // The switch itself is tested with real git (worktrees.test.ts): here, only what's said about it.
    const useBranch = vi.spyOn(agents, 'useBranch').mockImplementation(async (id, branch) => {
      repos.agents.setWorktree(id, null, branch);
      return { agent: agents.get(id)!, note };
    });
    const issue = { id: 'ME-9', title: 'X', url: 'https://linear.app/x/issue/ME-9', branch: 'me-9-x' };
    const out = await lead.delegate({ direct: true, agent: 'pip', task: PROMPTS.hello, issue });
    expect(useBranch).toHaveBeenCalledWith(pip.id, 'me-9-x');
    expect(out).toContain(`${note} Pip has been told; tell the person.`);
    const task = transcript(pip.id).find((b) => b.type === 'user');
    expect(task && 'text' in task ? task.text : '').toContain(
      `Linear's branch for ME-9. ${note} Once it can be reached, merge in any work the remote has on it before you push.`,
    );
  });

  it("tells a workspace agent the issue's branch to switch its attached repos' worktrees to, and reports them", async () => {
    const issue = { id: 'ME-9', title: 'X', url: 'https://linear.app/x/issue/ME-9', branch: 'me-9-x' };
    const taskOf = (agentId: string) => {
      const task = transcript(agentId).find((b) => b.type === 'user');
      return task && 'text' in task ? task.text : '';
    };
    // No attached repos: nothing to switch.
    const moss = await agents.create({ roomId: garden.id, name: 'Moss' });
    const mossTask = delegationId(
      await lead.delegate({ direct: true, agent: 'moss', task: PROMPTS.hello, issue }),
    );
    expect(taskOf(moss.id)).not.toContain("Linear's branch");
    expect(await lead.collect(mossTask)).not.toHaveProperty('repoWorktrees');

    const app = join(dir, 'garden', 'app');
    mkdirSync(join(app, '.git'), { recursive: true });
    new RoomRegistry(repos.rooms).update(garden.id, { repos: [app] });
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const id = delegationId(await lead.delegate({ direct: true, agent: 'pip', task: PROMPTS.hello, issue }));
    expect(taskOf(pip.id)).toContain(`Linear's branch for ME-9 is "me-9-x".`);
    const worktree = { repo: app, path: join(dir, 'worktrees', 'pip', 'app') };
    repos.agents.addRepoWorktrees(pip.id, [worktree]);
    expect(await lead.collect(id)).toMatchObject({ worktree: null, repoWorktrees: [worktree] });
  });

  it('reports a task with its branch, and says when its answer was cut', async () => {
    const moss = await agents.create({ roomId: garden.id, name: 'Moss' });
    repos.agents.setWorktree(moss.id, null, 'me-1-water-the-plants');
    const task = `Water the plants ${'x'.repeat(4000)}`;
    const id = delegationId(await lead.delegate({ direct: true, agent: 'moss', task }));
    await until(() => transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Moss'));
    const report = transcript(majordomo.id).find((b) => b.type === 'user' && b.from === 'Moss');
    const text = report && 'text' in report ? report.text : '';
    expect(text).toMatch(/Cut at 3,000 of \d[\d,]* characters: collect with full: true for the rest\./);
    expect(text).toContain('Branch: me-1-water-the-plants');
    await until(() => repos.delegations.get(id)?.reportedAt !== null);
    expect(await lead.collect(id)).toMatchObject({ branch: 'me-1-water-the-plants' });
    expect((await lead.collect(id, { full: true })).answer).toContain(task);
  });

  it('collect gives the answer of a task not reported yet', async () => {
    const id = delegationId(await lead.delegate({ direct: true, room: 'garden', task: 'Rake the leaves' }));
    await until(() => repos.delegations.get(id)?.status === 'done');
    // As if the report never reached the majordomo (the app quit first).
    repos.db.prepare('UPDATE delegations SET reported_at = NULL WHERE id = ?').run(id);
    expect((await lead.collect(id)).answer).toContain('Rake the leaves');
  });

  it('won’t hand an agent work in another room: agents stay where they were created', async () => {
    const moss = await agents.create({ roomId: workshop.id, name: 'Moss' });
    const before = agents.list().length;
    await expect(
      lead.delegate({ direct: true, agent: 'moss', room: 'Garden', task: 'Weed the beds' }),
    ).rejects.toThrow(
      "Moss lives in Workshop, not Garden: agents don't move between rooms. Use an agent in Garden or leave out agent to create one there.",
    );
    expect(agents.get(moss.id)?.roomId).toBe(workshop.id);
    expect(agents.list()).toHaveLength(before);
    // Its own room, named or not, is fine.
    await lead.delegate({ direct: true, agent: 'moss', room: 'Workshop', task: 'Sharpen the tools' });
  });

  describe('names and ids', () => {
    const run = (name: string, args: Record<string, unknown>, call = toolCall()) =>
      lead
        .tools()
        .find((t) => t.name === name)!
        .run(args, call);

    it('never reuses a name, and once the app’s own run out names agents from standby, made up when none are', async () => {
      const pip = await agents.create({ roomId: workshop.id, name: 'Pip' });
      await agents.archive(pip.id);
      await expect(
        run('delegate', { direct: true, room: 'Garden', name: ' PIP ', task: PROMPTS.hello }),
      ).rejects.toThrow(/already been called "PIP", and names are never reused/);
      await expect(
        run('delegate', { direct: true, room: 'Garden', name: 'majordomo', task: PROMPTS.hello }),
      ).rejects.toThrow(/never reused/);
      for (const name of AGENT_NAMES.slice(1)) {
        repos.agents.archive(repos.agents.create({ roomId: workshop.id, name, engine: 'claude' }).id);
      }
      // None on standby yet: made up then and there.
      const out = await run('delegate', { direct: true, room: 'Garden', task: PROMPTS.hello });
      await until(() => lead.check(delegationId(out)).status === 'done');
      expect(lead.listAgents().map((a) => a.name)).toEqual([madeUpName(0)]);
      // It's the room's crew, so the next task goes to it instead of a new agent.
      const again = await run('delegate', { direct: true, room: 'Garden', task: PROMPTS.hello });
      expect(lead.check(delegationId(again)).agent).toBe(madeUpName(0));
      // A new agent elsewhere gets the next on standby.
      await until(() => repos.namePool.list('plants').length === 2);
      const next = repos.namePool.list('plants')[0];
      const there = await run('delegate', { direct: true, room: 'Workshop', task: PROMPTS.hello });
      expect(lead.check(delegationId(there)).agent).toBe(next);
    });

    it('notes the ids of the agents and rooms each call is about', async () => {
      const made = toolCall();
      const out = await run('delegate', { direct: true, room: 'Garden', task: PROMPTS.hello }, made);
      const id = delegationId(out);
      const pip = agents.list().find((a) => a.name === 'Pip')!;
      expect(made.ids).toEqual({ roomIds: [garden.id], agentIds: [pip.id] });
      await until(() => lead.check(id).status === 'done');
      for (const tool of ['check', 'collect']) {
        const call = toolCall();
        await run(tool, { delegationId: id }, call);
        expect(call.ids).toEqual({ agentIds: [pip.id] });
      }
      // By name, an existing agent: the call is credited to it, not to whoever has the name later.
      const again = toolCall();
      await run('delegate', { direct: true, agent: 'pip', task: PROMPTS.hello }, again);
      expect(again.ids).toEqual({ agentIds: [pip.id] });
      // The majordomo's own call: its card keeps them.
      await agents.send(majordomo.id, `${FAKE_PROMPTS.appTool}check ${JSON.stringify({ delegationId: id })}`);
      await until(() => !agents.isBusy(majordomo.id));
      expect(transcript(majordomo.id).filter((b) => b.type === 'tool')).toEqual([
        expect.objectContaining({ tool: 'mcp__estate__check', ok: true, agentIds: [pip.id] }),
      ]);
      expect(transcript(majordomo.id).find((b) => b.type === 'tool')).not.toHaveProperty('roomIds');
      // A call that fails before picking anyone notes nothing.
      const failed = toolCall();
      await expect(run('check', { delegationId: 'nope' }, failed)).rejects.toThrow();
      expect(failed.ids).toEqual({});
    });
  });

  describe('work an agent leaves running in the background', () => {
    const reportsFrom = (name: string) =>
      transcript(majordomo.id).filter((b) => b.type === 'user' && b.from === name);
    const start = async (more: Partial<Parameters<LeadService['delegate']>[0]> = { name: 'Pip' }) => {
      const out = await lead.delegate({
        direct: true,
        room: 'Workshop',
        task: FAKE_PROMPTS.background,
        ...more,
      });
      const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
      await until(() => agents.get(pip.id)?.status === 'waiting_background');
      return { id: delegationId(out), pip, session: engine.sessions.at(-1)! };
    };

    const tool = (name: string, args: Record<string, unknown>) =>
      lead
        .tools()
        .find((t) => t.name === name)!
        .run(args, toolCall());

    it('lists what each agent runs in the background', async () => {
      await start();
      const listed = JSON.parse(await runTool(lead, 'list_agents')) as {
        agents: Array<{ name: string; background: string[] }>;
      };
      expect(listed.agents.find((a) => a.name === 'Pip')?.background).toEqual([FAKE_REVIEWER.description]);
    });

    it('cancels by agent name, stopping its background work, and says so when it has no task', async () => {
      const { id, pip, session } = await start();
      expect(await tool('cancel', { agent: 'pip' })).toMatch(/Cancelled/);
      expect(session.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      expect(repos.delegations.get(id)?.status).toBe('cancelled');
      await expect(tool('cancel', { agent: pip.id })).rejects.toThrow('Pip has no task running.');
      await expect(tool('cancel', {})).rejects.toThrow('Give delegationId, or agent.');
    });

    it('stop_background stops the work, and the task waiting on it ends', async () => {
      const { id, session } = await start();
      expect(await tool('stop_background', { agent: 'Pip' })).toBe(
        `Stopped Pip's background work: ${FAKE_REVIEWER.description}.`,
      );
      expect(session.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      await until(() => repos.delegations.get(id)?.status !== 'running');
      expect(await tool('stop_background', { agent: 'Pip' })).toBe('Pip runs nothing in the background.');
    });

    it('a task with only background work left: cancel by agent points to stop_background once it’s reported', async () => {
      checkEveryMs = 40;
      const { id, pip } = await start();
      await until(() => repos.delegations.get(id)?.status === 'done');
      await expect(tool('cancel', { agent: pip.id })).rejects.toThrow(
        'Pip has no task running. To stop its background work, use stop_background.',
      );
    });

    it('keeps the task open while it waits, and reports once when it picks up by itself', async () => {
      const { id, pip, session } = await start();
      expect(repos.delegations.get(id)?.status).toBe('running');
      expect(lead.check(id).backgroundWork).toEqual([FAKE_REVIEWER.description]);
      expect(transcript(majordomo.id)).toContainEqual(
        expect.objectContaining({
          type: 'note',
          text: expect.stringContaining('waiting on work it runs in the background'),
        }),
      );
      expect(reportsFrom('Pip')).toHaveLength(0);
      // No turn runs while it waits, so it holds none of its engine's slots.
      expect(agents.isBusy(pip.id)).toBe(false);
      // It can't take on more meanwhile.
      await expect(lead.delegate({ direct: true, agent: 'Pip', task: 'Something else' })).rejects.toThrow(
        /busy/,
      );

      session.finishBackground({ wake: true });
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(repos.delegations.get(id)?.resultText).toContain('PR #12 is open');
      await until(() => reportsFrom('Pip').length === 1);
      await new Promise((r) => setTimeout(r, 80));
      // Never reported early: the report is all, with no finished message after it.
      expect(reportsFrom('Pip')).toHaveLength(1);
      expect(agents.get(pip.id)?.status).toBe('idle');
    });

    it('tells it once when the work ended and it didn’t pick up, then reports its answer', async () => {
      const { id, pip, session } = await start();
      session.finishBackground({ wake: false });
      await until(() =>
        transcript(pip.id).some(
          (b) => b.type === 'user' && b.from === 'Two Maggots Estate' && b.text.includes('No problems found'),
        ),
      );
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(repos.delegations.get(id)?.resultText).toContain('The work you ran in the background has ended');
      await until(() => reportsFrom('Pip').length === 1);
      const nudges = transcript(pip.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate');
      expect(nudges).toHaveLength(1);
    });

    /** Reported at the first check, on an issue, from an agent on a branch. */
    const reportedEarly = async () => {
      checkEveryMs = 40;
      const pip = await agents.create({ roomId: workshop.id, name: 'Pip' });
      repos.agents.setWorktree(pip.id, null, 'me-1-review-it');
      const started = await start({
        agent: 'Pip',
        issue: { id: 'ME-1', title: 'Review it', url: 'https://linear.app/x/issue/ME-1' },
      });
      await until(() => repos.delegations.get(started.id)?.status === 'done');
      await until(() => reportsFrom('Pip').length === 1);
      return started;
    };
    const finishedMessages = () =>
      reportsFrom('Pip').filter((b) => b.type === 'user' && b.text.startsWith('Pip finished the task on'));
    /** Gives a second message time to arrive, if one were coming. */
    const settle = () => new Promise((r) => setTimeout(r, 150));

    it('reports at the first check with what’s still running, then once it finishes, its final answer', async () => {
      const { id, session } = await reportedEarly();
      expect(repos.delegations.get(id)?.resultText).toContain(
        `of work in the background, still running: ${FAKE_REVIEWER.description}`,
      );

      const answer = `The reviewer found nothing. ${'Details. '.repeat(500)}`;
      session.finishBackground({ wake: true, reply: answer });
      await until(() => reportsFrom('Pip').length === 2);
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(2);
      expect(finishedMessages()).toHaveLength(1);
      const text = (finishedMessages()[0] as { text: string }).text;
      expect(text).toContain(`Pip finished the task on ME-1 "Review it" (delegation ${id})`);
      expect(text).toContain('The reviewer found nothing.');
      expect(text).toMatch(/Cut at 3,000 of \d[\d,]* characters: collect with full: true for the rest\./);
      expect(text).toContain('Branch: me-1-review-it');
      // collect has the final answer, not the one at the check.
      expect((await lead.collect(id, { full: true })).answer).toBe(answer);
      expect(lead.longRunningWork()).toEqual([]);
    });

    it('is still work on its issue until the majordomo has read both that it was reported and that it finished', async () => {
      const decision = {
        id: 'd1',
        room: { id: workshop.id, name: 'Workshop' },
        question: 'Merge it?',
        issue: { id: 'ME-1', title: 'Review it', url: 'https://linear.app/x/issue/ME-1' },
      };
      checkEveryMs = 40;
      await agents.create({ roomId: workshop.id, name: 'Pip' });
      await agents.send(majordomo.id, PROMPTS.long);
      const { session } = await start({ agent: 'Pip', issue: decision.issue });
      await until(() => agents.queued(majordomo.id).length === 1);
      // Between the two, so they're read in turns of their own.
      await agents.send(majordomo.id, PROMPTS.long);
      session.finishBackground({ wake: true, reply: 'The reviewer found nothing.' });
      await until(() => agents.queued(majordomo.id).length === 3);
      await agents.interrupt(majordomo.id);
      await until(() => agents.queued(majordomo.id).length === 1 && agents.isBusy(majordomo.id));
      expect(reportsFrom('Pip')).toHaveLength(1);
      expect(lead.workingOn(decision)).toBe(true);
      await agents.interrupt(majordomo.id);
      await until(() => reportsFrom('Pip').length === 2 && !agents.isBusy(majordomo.id));
      expect(lead.workingOn(decision)).toBe(false);
    });

    it('background work that ends after the turn did, with no pickup: it’s told, then the majordomo hears once', async () => {
      const { pip, session } = await reportedEarly();
      session.finishBackground({ wake: false });
      await until(() => finishedMessages().length === 1);
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(2);
      expect(
        transcript(pip.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate'),
      ).toHaveLength(1);
    });

    it('a turn that ends after its background work did: one finished message, not one for each', async () => {
      const { pip, session } = await reportedEarly();
      // Picked up again while the work still runs: that turn's end isn't the finish.
      await agents.send(pip.id, PROMPTS.hello, { from: 'Two Maggots Estate' });
      await until(() => transcript(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(1);
      // The work ends during a turn; the turn ends after.
      await agents.send(pip.id, PROMPTS.toolAllow, { from: 'Two Maggots Estate' });
      await until(() => agents.openPermissions(pip.id).length === 1);
      // As Claude does, it starts a turn about the ended work once this one is over.
      session.finishBackground({ wake: true, reply: 'The review is in: all clear.' });
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(1);
      agents.respondPermission(agents.openPermissions(pip.id)[0]!.requestId, { behavior: 'allow' });
      await until(() => finishedMessages().length === 1);
      await settle();
      // Not the turn the work ended in: the one after, about it. And nothing more.
      expect(reportsFrom('Pip')).toHaveLength(2);
      expect((finishedMessages()[0] as { text: string }).text).toContain('The review is in: all clear.');
      // It picked up by itself: never told the work ended.
      expect(
        transcript(pip.id).filter((b) => b.type === 'user' && b.text.includes('has ended')),
      ).toHaveLength(0);
    });

    it('once the person writes to it, its finish is theirs: no nudge or finished message, only what they said', async () => {
      const { pip, session } = await reportedEarly();
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => transcript(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      // It may still start a turn about the work, which would say more.
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(1);
      session.finishBackground({ wake: false });
      await settle();
      expect(finishedMessages()).toEqual([]);
      expect(reportsFrom('Pip').slice(1)).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(/^The person wrote to Pip directly[\s\S]*Pip replied:\s+pong/),
        }),
      ]);
      expect(
        transcript(pip.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate'),
      ).toHaveLength(0);
      // Free for the next task.
      await expect(lead.delegate({ direct: true, agent: 'Pip', task: PROMPTS.hello })).resolves.toMatch(
        /Delegated/,
      );
    });

    it('passes on what they said with the turn it starts about the work, once', async () => {
      const { pip, session } = await reportedEarly();
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => transcript(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      session.finishBackground({ wake: true, reply: 'The review is in: all clear.' });
      await settle();
      expect(reportsFrom('Pip').slice(1)).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(
            /^The person wrote to Pip directly[\s\S]*The review is in: all clear\./,
          ),
        }),
      ]);
    });

    it('says in the finished message what they answered it meanwhile', async () => {
      const { pip, session } = await reportedEarly();
      lead.personAnswered(pip.id, [{ question: 'Which shelf?', options: [] }], ['The top one']);
      session.finishBackground({ wake: true, reply: 'All clear.' });
      await until(() => finishedMessages().length === 1);
      expect((finishedMessages()[0] as { text: string }).text).toContain(
        'Asked "Which shelf?", they answered: The top one',
      );
    });

    it.each([
      ['the person’s Stop', (id: string) => agents.stopBackground(id)],
      ['the majordomo’s stop_background', () => tool('stop_background', { agent: 'Pip' })],
      ['an interrupt or cancel', (id: string) => agents.interrupt(id)],
    ])('after %s, nothing more is sent, even if it picks up', async (_, stop) => {
      const { id, pip, session } = await reportedEarly();
      session.wakeOnStop = true;
      await stop(pip.id);
      // It picks up about the stop, as Claude can: what it says isn't passed on.
      await until(() =>
        transcript(pip.id).some((b) => b.type === 'assistant' && b.text === 'The reviewer was stopped.'),
      );
      await settle();
      expect(reportsFrom('Pip')).toHaveLength(1);
      // Cancelling it now: it was already reported.
      expect(await lead.cancel(id)).toBe('That delegation already ended (done).');
      // Free for the next task.
      await expect(lead.delegate({ direct: true, agent: 'Pip', task: PROMPTS.hello })).resolves.toMatch(
        /Delegated/,
      );
    });

    it('interrupting it stops the background work and ends the task', async () => {
      const { id, pip, session } = await start();
      await agents.interrupt(pip.id);
      expect(session.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      await until(() => repos.delegations.get(id)?.status === 'cancelled');
      await until(() => agents.get(pip.id)?.status === 'idle');
      expect(agents.isWaiting(pip.id)).toBe(false);
    });

    it('cancelling it does the same', async () => {
      const { id, pip, session } = await start();
      expect(await lead.cancel(id)).toMatch(/Cancelled/);
      expect(session.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      expect(repos.delegations.get(id)?.status).toBe('cancelled');
      expect(agents.isWaiting(pip.id)).toBe(false);
    });

    it('work that ended just as the turn did: waits a moment for Claude to pick up, then reports', async () => {
      wakeMs = 150;
      const out = await lead.delegate({
        direct: true,
        room: 'Workshop',
        name: 'Pip',
        task: FAKE_PROMPTS.backgroundEndsFirst,
      });
      const id = delegationId(out);
      const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
      await until(() => transcript(pip.id).some((b) => b.type === 'turn_end'));
      expect(repos.delegations.get(id)?.status).toBe('running');
      // Not handed anything else meanwhile, though nothing runs.
      await expect(lead.delegate({ direct: true, agent: 'Pip', task: 'Something else' })).rejects.toThrow(
        /busy/,
      );
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(repos.delegations.get(id)?.resultText).toContain('The quick review is done.');
      // It wasn't waiting on that work, so it isn't told about it.
      expect(transcript(pip.id).some((b) => b.type === 'user' && b.from === 'Two Maggots Estate')).toBe(
        false,
      );
      await until(() => reportsFrom('Pip').length === 1);
    });

    it('interrupting a turn while background work runs stops that work too', async () => {
      const { id, pip, session } = await start();
      await agents.send(pip.id, PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      await agents.interrupt(pip.id);
      expect(session.stoppedBackground).toEqual([FAKE_REVIEWER.id]);
      await until(() => repos.delegations.get(id)?.status === 'cancelled');
    });

    it('later checks tell the majordomo about the work, not report the task again, and stop once it’s stopped', async () => {
      checkEveryMs = 40;
      const { id, pip } = await start();
      await until(() => repos.delegations.get(id)?.status === 'done');
      const followUps = () =>
        transcript(majordomo.id).filter(
          (b) =>
            b.type === 'user' &&
            b.from === 'Two Maggots Estate' &&
            b.text.startsWith('Pip has had work running'),
        );
      await until(() => followUps().length >= 2);
      expect(followUps()[0]).toMatchObject({ text: expect.stringContaining(FAKE_REVIEWER.description) });
      expect(reportsFrom('Pip')).toHaveLength(1);
      expect(lead.longRunningWork()).toEqual([
        expect.objectContaining({ agentId: pip.id, tasks: [FAKE_REVIEWER.description] }),
      ]);

      await tool('stop_background', { agent: 'Pip' });
      await until(() => lead.longRunningWork().length === 0);
      const after = followUps().length;
      await new Promise((r) => setTimeout(r, 120));
      expect(followUps()).toHaveLength(after);
    });

    it('after the first check, an interrupt or a new task means nothing more is passed on', async () => {
      checkEveryMs = 40;
      const { id, pip } = await start();
      await until(() => repos.delegations.get(id)?.status === 'done');
      await until(() => reportsFrom('Pip').length === 1);
      await agents.interrupt(pip.id);
      await new Promise((r) => setTimeout(r, 60));
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => transcript(pip.id).filter((b) => b.type === 'turn_end').length >= 2);
      await new Promise((r) => setTimeout(r, 60));
      expect(reportsFrom('Pip')).toHaveLength(1);
    });

    const nudges = (pip: Agent) =>
      transcript(pip.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate');

    it('a server isn’t waited on: once it’s found to be one, the task ends with the answer it gave, unnudged', async () => {
      const { id, pip, session } = await start({ name: 'Pip', task: FAKE_PROMPTS.server });
      expect(repos.delegations.get(id)?.status).toBe('running');
      session.servers.set(FAKE_SERVER.id, 0);
      await agents.checkServing(pip.id);
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(repos.delegations.get(id)?.resultText).toContain('The dev server is up.');
      await until(() => reportsFrom('Pip').length === 1);
      expect(nudges(pip)).toHaveLength(0);
      // Still running, for the person to try.
      expect(agents.backgroundTasks(pip.id)).toEqual([FAKE_SERVER]);
      expect(lead.longRunningWork()).toEqual([]);
    });

    it('a server already listening when the turn ends: the task ends then, never held (ME-159)', async () => {
      const out = await lead.delegate({
        direct: true,
        room: 'Workshop',
        name: 'Pip',
        task: FAKE_PROMPTS.serverListening,
      });
      const id = delegationId(out);
      const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(repos.delegations.get(id)?.resultText).toContain('The dev server is up.');
      expect(nudges(pip)).toHaveLength(0);
      expect(lead.longRunningWork()).toEqual([]);
      expect(agents.backgroundTasks(pip.id)).toEqual([FAKE_SERVER]);
    });

    it('work that isn’t a server still holds the task after the turn-end check', async () => {
      const { id } = await start();
      await new Promise((r) => setTimeout(r, 80));
      expect(repos.delegations.get(id)?.status).toBe('running');
    });

    it('a server that stops while its task is held is still no work that ended: no nudge', async () => {
      const { id, pip, session } = await start({ name: 'Pip', task: FAKE_PROMPTS.server });
      session.servers.set(FAKE_SERVER.id, 0);
      await agents.checkServing(pip.id);
      // Before the wake: it stops (or crashes) right after it's found.
      await agents.stopBackground(pip.id);
      await until(() => repos.delegations.get(id)?.status === 'done');
      await new Promise((r) => setTimeout(r, 80));
      expect(nudges(pip)).toHaveLength(0);
      expect(agents.endedBackground(pip.id)).toEqual([]);
    });

    it('work beside a server holds the task until it ends, and only that work is passed on', async () => {
      const { id, pip, session } = await start({ name: 'Pip', task: FAKE_PROMPTS.serverAndReviewer });
      session.servers.set(FAKE_SERVER.id, 0);
      await agents.checkServing(pip.id);
      await new Promise((r) => setTimeout(r, 80));
      expect(repos.delegations.get(id)?.status).toBe('running');
      session.finishBackground({ wake: false });
      await until(() => repos.delegations.get(id)?.status === 'done');
      expect(nudges(pip)).toHaveLength(1);
      expect((nudges(pip)[0] as { text: string }).text).toContain(': No problems found.');
    });

    it('a stopped session takes its background work with it, and the task ends', async () => {
      const { id, pip } = await start();
      await expect(agents.archive(pip.id)).rejects.toThrow(/waiting on work it runs in the background/);
      await agents.stop(pip.id);
      await until(() => repos.delegations.get(id)?.status === 'cancelled');
      expect(agents.backgroundTasks(pip.id)).toEqual([]);
      expect(agents.get(pip.id)?.status).not.toBe('waiting_background');
    });
  });

  it('briefs a fresh majordomo session on the work under way', async () => {
    expect(lead.briefing()).not.toMatch(/Tasks under way/);
    const out = await lead.delegate({ direct: true, room: 'Workshop', name: 'Wren', task: PROMPTS.long });
    const briefing = lead.briefing();
    expect(briefing).toMatch(/fresh session/);
    expect(briefing).toMatch(/Rooms: .*Workshop: 0\/2 in flight/);
    expect(briefing).toContain(`- delegation ${delegationId(out)}: Wren, work on no issue: ${PROMPTS.long}`);
    expect(briefing).toMatch(/list_rooms, list_agents, list_queue, check, collect .* and read_chat/);
    expect(briefing).not.toMatch(/wrote directly/);
    await lead.cancel(delegationId(out));
  });

  it('tells a fresh majordomo session whom the person wrote to directly since its last reply', async () => {
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const moss = await agents.create({ roomId: workshop.id, name: 'Moss' });
    repos.messages.add(moss.id, { type: 'user', text: 'Before the reply.' });
    await new Promise((r) => setTimeout(r, 5));
    repos.messages.add(majordomo.id, { type: 'assistant', text: 'All quiet.' });
    await new Promise((r) => setTimeout(r, 5));
    repos.messages.add(pip.id, { type: 'user', text: 'Water the roses.' });
    repos.messages.add(moss.id, { type: 'user', text: 'From the majordomo.', from: 'Majordomo' });
    expect(lead.briefing()).toContain(
      'The person wrote directly to Pip (Garden) since your last reply: read_chat shows what was said.',
    );
  });

  describe('decisions left to the person', () => {
    type Open = NeedsYouItem & { kind: 'decision' };
    let open: Open[];
    let asked: unknown[][];
    let decide: LeadService;
    const run = (name: string, args: Record<string, unknown>, call = toolCall()) =>
      decide
        .tools()
        .find((t) => t.name === name)!
        .run(args, call);
    /** What Needs-you does at the reply's end: opens what was coming, stored as it stores them. */
    let coming: Array<Decision & { id: string }>;
    let askedIn: string[];
    const replyEnds = () => {
      for (const d of coming.splice(0)) {
        const { id, ...stored } = d;
        const item: Open = {
          ...stored,
          kind: 'decision',
          id,
          agentId: majordomo.id,
          createdAt: Date.now(),
          resolvedAt: null,
        };
        open.push(item);
        repos.db
          .prepare(
            'INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(item.id, item.agentId, item.kind, JSON.stringify(stored), item.createdAt);
      }
    };
    const said = async (
      text: string,
      extra: { from?: string; queuedAt?: number; answering?: string } = {},
    ) => {
      const { answering, ...body } = extra;
      const m = repos.messages.add(majordomo.id, { type: 'user', text, ...body });
      if (answering) repos.links.add(m.id, 'answers', { decisionId: answering });
      await new Promise((r) => setTimeout(r, 5));
    };

    const make = (time?: TimeKeeper) =>
      new LeadService({
        agents,
        repos,
        rooms: new RoomRegistry(repos.rooms),
        time,
        ask: async (...args) => {
          asked.push(args);
          return 'B';
        },
        decisions: {
          coming: (_id, d, by) => {
            const id = `d${open.length + coming.length + 1}`;
            coming.push({ ...d, id });
            askedIn.push(by.messageId!);
            return id;
          },
          asking: () => coming,
          hasComing: () => coming.length > 0,
          open: () => open,
          decided: (ids) => (open = open.filter((i) => !ids.includes(i.id))),
        },
      });
    /** Asks one decision in each room, as one reply. */
    const askBoth = async (issues: { garden?: IssueRef; workshop?: IssueRef } = {}) => {
      await run('tell_papa', {
        text: 'Ship the footer?',
        room: 'Garden',
        decision: { question: 'Ship the footer?' },
      });
      await run('tell_papa', {
        text: 'Which font?',
        room: 'Workshop',
        decision: { question: 'Which font?' },
      });
      coming[0]!.issue = issues.garden;
      coming[1]!.issue = issues.workshop;
      replyEnds();
    };

    beforeEach(() => {
      open = [];
      asked = [];
      coming = [];
      askedIn = [];
      decide = make();
    });

    it('tells the person about a room as the majordomo’s own message, with no card, marking its decision', async () => {
      const call = toolCall();
      await expect(
        run(
          'tell_papa',
          {
            text: 'Pip is done. **Ship the footer?**',
            room: 'Garden',
            decision: { question: 'Ship the footer?' },
          },
          call,
        ),
      ).resolves.toMatch(/Garden waits on their decision/);
      // The call is about Garden, so the chat ties it to the room.
      expect(call.ids).toEqual({ roomIds: [garden.id] });
      await expect(run('tell_papa', { text: 'Workshop is quiet.', room: workshop.id })).resolves.toBe(
        'Shown to the person about Workshop.',
      );
      await run('tell_papa', { text: 'Take a day off?', decision: { question: 'Take a day off?' } });
      const said = repos.messages.list(majordomo.id).filter((m) => m.body.type === 'assistant');
      expect(said.map((m) => m.body)).toEqual([
        { type: 'assistant', text: 'Pip is done. **Ship the footer?**', roomId: garden.id },
        { type: 'assistant', text: 'Workshop is quiet.', roomId: workshop.id },
        { type: 'assistant', text: 'Take a day off?' },
      ]);
      expect(coming).toEqual([
        { id: 'd1', room: { id: garden.id, name: 'Garden' }, question: 'Ship the footer?' },
        { id: 'd2', room: null, question: 'Take a day off?' },
      ]);
      expect(askedIn).toEqual([said[0]!.id, said[2]!.id]);
      await expect(run('tell_papa', { text: 'x', room: 'Nowhere' })).rejects.toThrow(/Nowhere/);
      replyEnds();
      expect(JSON.parse(await run('list_decisions', {}))).toEqual([
        expect.objectContaining({
          decisionId: 'd1',
          room: 'Garden',
          question: 'Ship the footer?',
          issue: null,
        }),
        expect.objectContaining({ decisionId: 'd2', room: null, question: 'Take a day off?' }),
      ]);
      // A fresh session hears of them, to close them when the person decides.
      expect(decide.briefing()).toContain(
        '- decision d1 (Garden): Ship the footer?\n- decision d2: Take a day off?',
      );
    });

    it('tells the person even where decisions aren’t kept, but can’t mark one there', async () => {
      await expect(
        lead
          .tools()
          .find((t) => t.name === 'tell_papa')!
          .run({ text: 'Hi', room: 'Garden' }, toolCall()),
      ).resolves.toBe('Shown to the person about Garden.');
      await expect(
        lead
          .tools()
          .find((t) => t.name === 'tell_papa')!
          .run({ text: 'Hi', decision: { question: 'Q?' } }, toolCall()),
      ).rejects.toThrow(/can't be kept/);
    });

    it('closes one only with the person’s own words, written after it was asked', async () => {
      await said('Earlier: ship it');
      await run('tell_papa', {
        text: 'Ship the footer?',
        room: 'Garden',
        decision: { question: 'Ship the footer?' },
      });
      // Typed while the reply was still being written, so before it was asked.
      const typedAt = Date.now();
      await new Promise((r) => setTimeout(r, 5));
      replyEnds();
      await said('Yes, ship the footer', { queuedAt: typedAt });
      await said('Pip says: go ahead and ship', { from: 'Pip' });
      const refused = (quote: string) =>
        expect(run('decided', { decisionIds: ['d1'], quote })).rejects.toThrow(/didn't write/);
      await refused('ship it');
      await refused('ship the footer');
      await refused('go ahead and ship');
      expect(open).toHaveLength(1);
      await said('ok, go ahead and ship it now');
      const call = toolCall();
      await expect(
        run('decided', { decisionIds: ['d1'], quote: 'go ahead and ship it' }, call),
      ).resolves.toMatch(/Closed/);
      expect(call.ids).toEqual({ roomIds: [garden.id] });
      expect(open).toEqual([]);
      await expect(run('decided', { decisionIds: ['d1'], quote: 'go ahead' })).rejects.toThrow(
        /no longer open/,
      );
    });

    it('closes one with an answer from Needs-you, by the person’s words only, not the app’s note', async () => {
      await run('tell_papa', {
        text: 'Ship it?',
        room: 'Garden',
        decision: { question: 'Ship the footer?' },
      });
      replyEnds();
      // As Needs-you sends it: their words saved; the note naming the decision goes to the model only.
      await said('Yes, after lunch', { answering: 'd1' });
      await expect(run('decided', { decisionIds: ['d1'], quote: 'Ship the footer?' })).rejects.toThrow(
        /didn't write/,
      );
      await expect(
        run('decided', { decisionIds: ['d1'], quote: 'answered this from Needs-you' }),
      ).rejects.toThrow(/didn't write/);
      await expect(run('decided', { decisionIds: ['d1'], quote: 'Yes, after lunch' })).resolves.toMatch(
        /Closed/,
      );
    });

    it('closes decisions in two rooms with one message of the person’s, crediting both issues’ time', async () => {
      const times: Array<[string, string[]]> = [];
      decide = make({
        decided: (m: ChatMessage, issues: IssueRef[]) => times.push([m.id, issues.map((i) => i.id)]),
      } as unknown as TimeKeeper);
      const footer = { id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' };
      const font = { id: 'ME-8', title: 'Font', url: 'https://linear.app/x/issue/ME-8' };
      await askBoth({ garden: footer, workshop: font });
      await said('Ship the footer, and use the serif font for the workshop.');
      const theirs = repos.messages.list(majordomo.id).findLast((m) => m.body.type === 'user')!;
      const call = toolCall();
      await expect(
        run('decided', { decisionIds: ['d1', 'd2'], quote: 'Ship the footer, and use the serif font' }, call),
      ).resolves.toBe('Closed: "Ship the footer?", "Which font?".');
      expect(open).toEqual([]);
      expect(call.ids).toEqual({ roomIds: [garden.id, workshop.id] });
      // One message, so its time is shared: told once, with both.
      expect(times).toEqual([[theirs.id, ['ME-7', 'ME-8']]]);
    });

    it('records steps the person approved ahead, only on an issue and only as their words or the question name them', async () => {
      const footer = { id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' };
      const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
      repos.delegations.create({
        leadAgentId: majordomo.id,
        workerAgentId: pip.id,
        goalId: 'g',
        task: 't',
        issue: footer,
      });
      // The font's issue isn't in flight in Workshop.
      await askBoth({ garden: footer, workshop: { ...footer, id: 'ME-8', title: 'Font' } });
      await said('Ship the footer, merge it once CI is green. Serif for the font, merge that too.');
      await expect(
        run('decided', {
          decisionIds: ['d2'],
          quote: 'Serif for the font, merge that too.',
          approves: ['merge'],
        }),
      ).rejects.toThrow(/isn't about an issue in flight.*Nothing was closed/);
      await expect(
        run('decided', { decisionIds: ['d1'], quote: 'Ship the footer', approves: ['merge', 'release'] }),
      ).rejects.toThrow(/name merge or release: only approve what they approved\. Nothing was closed/);
      expect(open).toHaveLength(2);
      expect(repos.approvals.list('ME-7', garden.id, 0)).toEqual([]);
      await expect(
        run('decided', { decisionIds: ['d1'], quote: 'merge it once CI is green', approves: ['merge'] }),
      ).resolves.toMatch(
        /approved merge for ME-7: go ahead with it when the time comes, without asking again/,
      );
      expect(repos.approvals.list('ME-7', garden.id, 0)).toMatchObject([{ step: 'merge', decisionId: 'd1' }]);
      const rooms = JSON.parse(await run('list_rooms', {}));
      expect(rooms.find((r: { name: string }) => r.name === 'Garden')).toMatchObject({
        approved: { 'ME-7': ['merge'] },
      });
      expect(rooms.find((r: { name: string }) => r.name === 'Workshop').approved).toBeUndefined();
    });

    it('leaves decisions open when the person’s message settles none, or only some, of them', async () => {
      await askBoth();
      await said('Hold on, let me think about these.');
      // Nothing closes on its own: only decided does, and only with words that settle one.
      expect(open.map((d) => d.id)).toEqual(['d1', 'd2']);
      await said('Ship the footer. Still thinking about the font.');
      await expect(run('decided', { decisionIds: ['d1'], quote: 'Ship the footer.' })).resolves.toMatch(
        /Closed/,
      );
      expect(open.map((d) => d.id)).toEqual(['d2']);
      // An id that's closed fails the whole call, closing nothing.
      await expect(run('decided', { decisionIds: ['d1', 'd2'], quote: 'Ship the footer.' })).rejects.toThrow(
        /no longer open \(d1\).*Nothing was closed/,
      );
      expect(open.map((d) => d.id)).toEqual(['d2']);
    });

    it('closes decisions with the person’s answer to an ask_papa question', async () => {
      await askBoth();
      const q = repos.needsYou.add(majordomo.id, {
        kind: 'question',
        question: 'Anything else before I go on?',
      });
      repos.needsYou.setAnswer(q.id, 'Yes: ship the footer and use the serif font.');
      repos.needsYou.resolve([q.id]);
      await expect(
        run('decided', { decisionIds: ['d1', 'd2'], quote: 'ship the footer and use the serif font' }),
      ).resolves.toMatch(/Closed/);
      expect(open).toEqual([]);
    });

    it('closes only its own card’s decision with an answer from Needs-you', async () => {
      await askBoth();
      await said('Serif, for both', { answering: 'd2' });
      await expect(run('decided', { decisionIds: ['d1'], quote: 'Serif, for both' })).rejects.toThrow(
        /answer from Needs-you to .*answers only that decision, not "Ship the footer\?"/,
      );
      await expect(run('decided', { decisionIds: ['d1', 'd2'], quote: 'Serif, for both' })).rejects.toThrow(
        /Nothing was closed/,
      );
      expect(open).toHaveLength(2);
      await expect(run('decided', { decisionIds: ['d2'], quote: 'Serif, for both' })).resolves.toBe(
        'Closed: "Which font?".',
      );
      expect(open.map((d) => d.id)).toEqual(['d1']);
    });

    it('ties a decision to an issue in flight in its room, which settles once that’s done or released or the room goes', async () => {
      const issue = { id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' };
      await expect(
        run('tell_papa', {
          text: 'Plans',
          room: 'Garden',
          decision: { question: 'Which plan?', issueId: 'ME-7' },
        }),
      ).rejects.toThrow(/isn't in flight or queued in Garden/);
      await expect(
        run('tell_papa', { text: 'Plans', decision: { question: 'Which plan?', issueId: 'ME-7' } }),
      ).rejects.toThrow(/give the room/);
      const plan = await decide.delegate({
        phase: 'plan',
        room: 'Garden',
        name: 'Pip',
        task: PROMPTS.hello,
        issue,
      });
      await until(() => decide.check(delegationId(plan)).status === 'done');
      await run('tell_papa', {
        text: 'Plans',
        room: 'Garden',
        decision: { question: 'Which plan?', issueId: 'ME-7' },
      });
      const [d] = coming;
      expect(d).toMatchObject({ issue: { id: 'ME-7' }, handOut: delegationId(plan) });
      expect(decide.decisionSettled(d!)).toBe(false);
      // Handing out more isn't the person's answer.
      const pip = agents.list().find((a) => a.name === 'Pip')!;
      const work = await decide.delegate({ direct: true, agent: pip.id, task: PROMPTS.hello, issue });
      expect(decide.decisionSettled(d!)).toBe(false);
      await until(() => decide.check(delegationId(work)).status === 'done');
      repos.issueTime.release(issue, Date.now());
      expect(decide.decisionSettled(d!)).toBe(true);
      // One with no issue settles only when its room goes.
      const loose = { room: { id: garden.id, name: 'Garden' }, question: 'Ship?' };
      expect(decide.decisionSettled(loose)).toBe(false);
      expect(decide.decisionSettled({ room: null, question: 'Ship?' })).toBe(false);
      expect(decide.decisionSettled({ ...loose, room: { id: 'gone', name: 'Shed' } })).toBe(true);
    });

    it('asks the person a question about rooms, telling Needs-you which', async () => {
      const call = toolCall();
      await expect(
        run(
          'ask_papa',
          { question: 'Which first?', options: ['A', 'B'], rooms: ['Garden', workshop.id] },
          call,
        ),
      ).resolves.toBe('The person answered: B');
      expect(call.ids).toEqual({ roomIds: [garden.id, workshop.id] });
      expect(asked).toEqual([
        [
          majordomo.id,
          'Which first?',
          ['A', 'B'],
          [
            { id: garden.id, name: 'Garden' },
            { id: workshop.id, name: 'Workshop' },
          ],
          undefined,
          undefined,
        ],
      ]);
      await expect(run('ask_papa', { question: 'x', rooms: ['Nowhere'] })).rejects.toThrow(/Nowhere/);
      expect(asked).toHaveLength(1);
      const issues = [{ id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' }];
      await run('ask_papa', { question: 'Now?', issues });
      expect(asked.at(-1)?.at(-1)).toEqual(issues);
    });

    it('says what the person’s message is about: issues, clients, neither, or an earlier message', async () => {
      const said: MessageAbout[] = [];
      decide = make({ saysAbout: (a: MessageAbout) => said.push(a) } as unknown as TimeKeeper);
      const footer = { id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' };
      await expect(run('about_issue', { issues: [footer], clients: ['Moonbeam Pickles'] })).resolves.toBe(
        "Noted: the person's message is about ME-7, Moonbeam Pickles's Business Operations.",
      );
      await expect(run('about_issue', { none: true, message: 'm1' })).resolves.toMatch(/no issue or client/);
      expect(said).toEqual([
        { issues: [footer], clients: ['Moonbeam Pickles'], none: false, messageId: undefined },
        { issues: [], clients: [], none: true, messageId: 'm1' },
      ]);
    });
  });

  describe('read_chat', () => {
    const read = async (args: Record<string, unknown>) =>
      JSON.parse(
        await lead
          .tools()
          .find((t) => t.name === 'read_chat')!
          .run(args, toolCall()),
      ) as {
        agent: string;
        room: string;
        engine: string;
        archived?: boolean;
        working?: string;
        older: string | null;
        entries: Array<{ id: string; kind: string; who?: string; text: string }>;
        matches: Array<{ agent?: string; room?: string; who?: string; text: string }>;
        message: { text: string };
      };

    it('reads an agent in a repo room, with what the person wrote to it directly, changing nothing', async () => {
      const shed = repos.rooms.create({ name: 'Shed', kind: 'repo', path: join(dir, 'shed') });
      const pip = await agents.create({ roomId: shed.id, name: 'Pip' });
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => transcript(pip.id).some((b) => b.type === 'turn_end'));
      const before = {
        messages: transcript(pip.id),
        starts: engine.started.length,
        agent: agents.get(pip.id),
      };

      const got = await read({ agent: 'pip' });
      expect(got).toMatchObject({ agent: 'Pip', room: 'Shed', engine: 'claude', older: null });
      expect(got.entries.map((e) => [e.who, e.text])).toEqual([
        ['The person', PROMPTS.hello],
        ['Pip', 'pong'],
      ]);
      expect((await read({ agent: pip.id })).entries).toEqual(got.entries);
      expect(lead.listAgents()[0]?.personWroteAt).toEqual(expect.any(String));

      expect(transcript(pip.id)).toEqual(before.messages);
      expect(engine.started).toHaveLength(before.starts);
      expect(agents.get(pip.id)).toEqual(before.agent);
    });

    it('reads an agent at work without interrupting it', async () => {
      const out = await lead.delegate({ direct: true, room: 'Workshop', name: 'Wren', task: PROMPTS.long });
      const wren = agents.list().find((a) => a.name === 'Wren')!;
      await until(() => agents.isBusy(wren.id));
      const got = await read({ agent: 'Wren' });
      expect(got.working).toMatch(/working now/);
      expect(got.entries[0]).toMatchObject({ who: 'Majordomo', text: expect.stringContaining(PROMPTS.long) });
      expect(agents.isBusy(wren.id)).toBe(true);
      expect(repos.delegations.get(delegationId(out))?.status).toBe('running');
      await lead.cancel(delegationId(out));
    });

    it('reads archived agents and the majordomo’s own chat, and says which agent it can’t tell', async () => {
      const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
      repos.messages.add(pip.id, { type: 'user', text: 'Old news.' });
      await agents.archive(pip.id);
      expect(await read({ agent: 'Pip' })).toMatchObject({
        agent: 'Pip',
        archived: true,
        entries: [expect.objectContaining({ text: 'Old news.' })],
      });
      repos.messages.add(majordomo.id, { type: 'user', text: 'Earlier, to you.' });
      expect((await read({ agent: 'majordomo' })).entries).toEqual([
        expect.objectContaining({ who: 'The person', text: 'Earlier, to you.' }),
      ]);
      await expect(agents.create({ roomId: workshop.id, name: 'pip' })).rejects.toThrow(/never reused/);
      // Agents from before names were never reused can share one: a live one comes before an archived one.
      const live = repos.agents.create({ roomId: workshop.id, name: 'Pip', engine: 'claude' });
      expect(await read({ agent: 'Pip' })).toMatchObject({ agentId: live.id, room: 'Workshop' });
      // Ones alike are told apart by id, room and when they were archived.
      repos.agents.archive(live.id);
      const archivedAt = new Date(repos.agents.get(live.id)!.archivedAt!).toISOString();
      const err = await read({ agent: 'Pip' }).catch((e: Error) => e.message);
      expect(err).toContain('More than one archived agent is called "Pip"');
      expect(err).toContain(`${live.id} in Workshop, archived ${archivedAt}`);
      expect(err).toContain(`${pip.id} in Garden, archived`);
      expect(await read({ agent: live.id })).toMatchObject({ agentId: live.id, archived: true });
      await expect(read({ agent: 'Nobody' })).rejects.toThrow(/No agent called "Nobody"/);
      await expect(read({})).rejects.toThrow(/Give agent/);
    });

    it('searches one chat or every chat, newest first, and reads a cut message whole', async () => {
      const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
      const moss = await agents.create({ roomId: workshop.id, name: 'Moss' });
      repos.messages.add(pip.id, { type: 'user', text: 'Where is the teapot?' });
      await new Promise((r) => setTimeout(r, 5));
      const long = repos.messages.add(moss.id, { type: 'assistant', text: `Teapot ${'x'.repeat(7000)}` });
      repos.messages.add(moss.id, { type: 'assistant', text: 'Nothing here.' });

      const every = await read({ search: 'TEAPOT' });
      expect(every.matches.map((m) => [m.agent, m.room, m.who])).toEqual([
        ['Moss', 'Workshop', 'Moss'],
        ['Pip', 'Garden', 'The person'],
      ]);
      const one = await read({ agent: 'Pip', search: 'teapot' });
      expect(one.matches).toEqual([expect.objectContaining({ text: 'Where is the teapot?' })]);
      expect(one.matches[0]).not.toHaveProperty('agent');

      const page = await read({ agent: 'Moss' });
      expect(page.entries[0]?.text).toMatch(/\[cut at 2000 of 7007 characters: read_chat with message: /);
      expect((await read({ agent: 'Moss', message: long.id })).message.text).toBe(
        `Teapot ${'x'.repeat(7000)}`,
      );
      await expect(read({ agent: 'Moss', message: long.id, search: 'x' })).rejects.toThrow(/message alone/);
      await expect(read({ message: long.id, search: 'x' })).rejects.toThrow(/Give agent with message/);
    });
  });

  it('won’t give a busy agent more work, and cancels on request', async () => {
    const out = await lead.delegate({ direct: true, room: 'Workshop', name: 'Wren', task: PROMPTS.long });
    await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Something else' })).rejects.toThrow(
      /busy/,
    );
    expect(await lead.cancel(delegationId(out))).toMatch(/Cancelled/);
    expect(lead.check(delegationId(out)).status).toBe('cancelled');
    await until(() => !agents.isBusy(agents.list().find((a) => a.name === 'Wren')?.id ?? ''));
    // Cancelling doesn't send the majordomo a report.
    expect(transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Wren')).toBe(false);
  });

  /** Hands Wren `task` (making it the first time) and waits for its turn to end. */
  async function wrenDoes(task: string): Promise<string> {
    const wren = agents.list().find((a) => a.name === 'Wren');
    const out = await lead.delegate({
      direct: true,
      room: 'Workshop',
      ...(wren ? { agent: 'Wren' } : { name: 'Wren' }),
      task,
    });
    await until(() => lead.check(delegationId(out)).status !== 'running');
    return delegationId(out);
  }
  const wrenId = () => agents.list().find((a) => a.name === 'Wren')!.id;
  const blockedInWorkshop = () => lead.roomLoad().find((l) => l.roomId === workshop.id)!.blocked;

  it('stops handing tasks to an agent whose last 3 failed, until the person lets them go', async () => {
    for (let i = 0; i < 3; i++) await wrenDoes(FAKE_PROMPTS.fail);
    await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Try again' })).rejects.toThrow(
      /Wren has failed its last 3 tasks\. Stop and ask the person how to go on\. It gets tasks again/,
    );
    expect(blockedInWorkshop()).toEqual([wrenId()]);
    expect(lead.listAgents().find((a) => a.name === 'Wren')).toMatchObject({ blocked: true });

    expect(lead.releaseTasks(wrenId(), 'person')).toBe(
      "Let go of Wren's 3 failed tasks: it can take tasks again.",
    );
    expect(transcript(majordomo.id)).toContainEqual(
      expect.objectContaining({
        type: 'note',
        text: expect.stringContaining("The person let go of Wren's failed tasks"),
      }),
    );
    expect(blockedInWorkshop()).toEqual([]);
    await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Try again' })).resolves.toContain(
      'Delegated',
    );
  });

  it('lets the majordomo let go of failed tasks with release_tasks', async () => {
    for (let i = 0; i < 3; i++) await wrenDoes(FAKE_PROMPTS.fail);
    const out = await lead
      .tools()
      .find((t) => t.name === 'release_tasks')!
      .run({ agent: 'Wren' }, toolCall());
    expect(out).toBe("Let go of Wren's 3 failed tasks: it can take tasks again.");
    expect(blockedInWorkshop()).toEqual([]);
  });

  it('unblocks an agent once the person writes to it and its turn succeeds', async () => {
    for (let i = 0; i < 3; i++) await wrenDoes(FAKE_PROMPTS.fail);
    expect(blockedInWorkshop()).toEqual([wrenId()]);
    await agents.send(wrenId(), PROMPTS.hello);
    await until(() => !agents.isBusy(wrenId()));
    expect(blockedInWorkshop()).toEqual([]);
  });

  it("doesn't count cancelled tasks toward the block", async () => {
    for (let i = 0; i < 3; i++) {
      const wren = agents.list().find((a) => a.name === 'Wren');
      const out = await lead.delegate({
        direct: true,
        room: 'Workshop',
        ...(wren ? { agent: 'Wren' } : { name: 'Wren' }),
        task: PROMPTS.long,
      });
      await lead.cancel(delegationId(out));
      await until(() => !agents.isBusy(wrenId()));
    }
    await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Try again' })).resolves.toContain(
      'Delegated',
    );
  });

  it('pauses a task stopped by the usage limit: it keeps its issue in flight and never blocks the agent', async () => {
    const issue = { id: 'ME-9', title: 'Limited', url: 'https://linear.app/x/issue/ME-9' };
    const out = await lead.delegate({
      direct: true,
      room: 'Workshop',
      name: 'Wren',
      task: FAKE_PROMPTS.limited,
      issue,
    });
    await until(() => lead.check(delegationId(out)).status !== 'running');
    expect(repos.delegations.get(delegationId(out))).toMatchObject({ status: 'paused' });
    expect(repos.delegations.issuesInFlight(workshop.id).map((f) => f.issue?.id)).toEqual(['ME-9']);
    await until(() => transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Wren'));
    expect(transcript(majordomo.id).find((b) => b.type === 'user' && b.from === 'Wren')).toMatchObject({
      text: expect.stringContaining("Wren was stopped by its engine's usage limit on"),
    });
    // Its paused task keeps Wren for it: cancelled (which doesn't count either), Wren takes the next.
    let paused = delegationId(out);
    for (let i = 0; i < 2; i++) {
      await lead.cancel(paused);
      paused = await wrenDoes(FAKE_PROMPTS.limited);
    }
    expect(blockedInWorkshop()).toEqual([]);
  });

  describe('carrying on paused tasks when the usage limit resets', () => {
    const HOUR = 3_600_000;
    const run = (name: string, args: Record<string, unknown>) =>
      lead
        .tools()
        .find((t) => t.name === name)!
        .run(args, toolCall());
    const fromApp = () =>
      transcript(majordomo.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate');
    const carryOnSent = () =>
      transcript(wrenId()).some(
        (b) => b.type === 'user' && b.from === 'Majordomo' && b.text.startsWith('Your task was paused'),
      );
    /** A task of Wren's on ME-9 stopped by the usage limit. */
    async function limitedTask(): Promise<string> {
      const out = await lead.delegate({
        direct: true,
        room: 'Workshop',
        name: 'Wren',
        task: FAKE_PROMPTS.limited,
        issue: { id: 'ME-9', title: 'Limited', url: 'https://linear.app/x/issue/ME-9' },
      });
      await until(() => lead.check(delegationId(out)).status === 'paused');
      return delegationId(out);
    }
    /** Its time comes: due now. */
    const due = (id: string) => repos.delegations.postpone(id, Date.now() - 1);

    // As at startup, once the sign-ins are checked.
    beforeEach(() => lead.start());

    it('carries nothing on before startup has checked the sign-ins', async () => {
      const fresh = new LeadService({ agents, repos, rooms: new RoomRegistry(repos.rooms) });
      const id = await limitedTask();
      due(id);
      fresh.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('paused');
      loginOk = false;
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('paused');
      loginOk = true;
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('running');
      fresh.stop();
    });

    it('carries on when the last used-up limit resets, as the status bar has it', async () => {
      const weekly = Date.now() + 40 * HOUR;
      limits = [
        { window: '5-hour', leftPercent: 0, resetsAt: Date.now() + 2 * HOUR },
        { window: 'weekly', leftPercent: 0, resetsAt: weekly },
      ];
      const id = await limitedTask();
      expect(repos.delegations.get(id)?.resumeAt).toBe(weekly);
      await until(() => transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Wren'));
      expect(transcript(majordomo.id).find((b) => b.type === 'user' && b.from === 'Wren')).toMatchObject({
        text: expect.stringContaining('It carries on by itself at about'),
      });
      expect(lead.roomLoad().find((l) => l.roomId === workshop.id)?.paused).toEqual({ [wrenId()]: weekly });
      expect(lead.listAgents().find((a) => a.name === 'Wren')).toMatchObject({
        pausedDelegationId: id,
        resumesAt: new Date(weekly).toISOString(),
      });
    });

    it("tries again in a while when no reset time is known, or when the engine's error says", async () => {
      const before = Date.now();
      const id = await limitedTask();
      const at = repos.delegations.get(id)?.resumeAt as number;
      expect(at).toBeGreaterThanOrEqual(before + RESUME_RETRY_MS);
      expect(at).toBeLessThanOrEqual(Date.now() + RESUME_RETRY_MS);
      expect(resetsIn('Quota exhausted. Resets in 41h36m.')).toBe((41 * 60 + 36) * 60_000);
      expect(resetsIn('resets in 2d 3h')).toBe((2 * 24 + 3) * HOUR);
      expect(resetsIn('resets in 15m')).toBe(15 * 60_000);
      expect(resetsIn('Hit a usage limit on your Claude plan.')).toBeUndefined();
    });

    it("hands out and carries on a task with its issue as Linear has it then, and without when Linear can't say", async () => {
      const asked: string[] = [];
      let version = 'Paint it green.';
      issueBrief = async (id) => {
        asked.push(id);
        return `${id}: Limited\n\n${version}`;
      };
      const id = await limitedTask();
      const handOut = transcript(wrenId()).find((b) => b.type === 'user' && b.from === 'Majordomo');
      expect(handOut).toMatchObject({
        text: expect.stringContaining(
          `${FAKE_PROMPTS.limited}\n\nThe issue in Linear as it is now (read it there again for anything newer):\n\nME-9: Limited\n\nPaint it green.\n\n`,
        ),
      });
      version = 'Paint it blue.';
      due(id);
      lead.resumePaused();
      await until(carryOnSent);
      const carried = transcript(wrenId())
        .filter((b) => b.type === 'user' && b.from === 'Majordomo')
        .at(-1);
      expect(carried).toMatchObject({ text: expect.stringContaining('ME-9: Limited\n\nPaint it blue.') });
      expect(asked).toEqual(['ME-9', 'ME-9']);
    });

    it("hands out and carries on a task as before when Linear can't say (signed out, the sign-in lapsed)", async () => {
      const id = await limitedTask();
      due(id);
      lead.resumePaused();
      await until(carryOnSent);
      const sent = transcript(wrenId()).filter((b) => b.type === 'user' && b.from === 'Majordomo');
      expect(sent).toHaveLength(2);
      for (const m of sent) expect(m).toMatchObject({ text: expect.stringContaining(FAKE_PROMPTS.limited) });
      for (const m of sent)
        expect(m).toMatchObject({ text: expect.not.stringContaining('The issue in Linear') });
    });

    it("doesn't carry a task on that was stopped while Linear was asked for its issue", async () => {
      const id = await limitedTask();
      let answer: (brief: string | null) => void = () => {};
      issueBrief = () => new Promise((r) => (answer = r));
      due(id);
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('running');
      await lead.cancel(id);
      answer('ME-9: Limited');
      await new Promise((r) => setTimeout(r, 20));
      expect(carryOnSent()).toBe(false);
    });

    it('carries on with the same agent when due, and tells the majordomo once', async () => {
      const id = await limitedTask();
      due(id);
      lead.resumePaused();
      expect(repos.delegations.get(id)).toMatchObject({ status: 'running', resumeAt: null });
      await until(carryOnSent);
      const told = () =>
        fromApp().filter((b) => b.type === 'user' && b.text.startsWith('Paused work carries on'));
      await until(() => told().length > 0);
      expect(told()).toHaveLength(1);
      expect(told()[0]).toMatchObject({
        text: expect.stringContaining(`- Wren: its task (delegation ${id}) on ME-9`),
      });
      expect(transcript(wrenId())).toContainEqual(
        expect.objectContaining({
          type: 'user',
          text: expect.stringContaining(`The task, in case you need it again:\n\n${FAKE_PROMPTS.limited}`),
        }),
      );
      await until(() => lead.check(id).status === 'done');
      // Its report reaches the majordomo as any task's does.
      await until(() =>
        transcript(majordomo.id).some(
          (b) =>
            b.type === 'user' && b.from === 'Wren' && b.text.includes(`finished the task (delegation ${id})`),
        ),
      );
      // It stayed in flight throughout.
      expect(repos.delegations.issuesInFlight(workshop.id).map((f) => f.issue?.id)).toEqual(['ME-9']);
    });

    it('waits while a limit is still used up', async () => {
      const id = await limitedTask();
      const later = Date.now() + HOUR;
      limits = [{ window: '5-hour', leftPercent: 0, resetsAt: later }];
      due(id);
      lead.resumePaused();
      expect(repos.delegations.get(id)).toMatchObject({ status: 'paused', resumeAt: later });
    });

    it('waits while the person has the agent busy, and carries on when its turn ends', async () => {
      const id = await limitedTask();
      await agents.send(wrenId(), PROMPTS.long);
      await until(() => agents.isBusy(wrenId()));
      due(id);
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('paused');
      await agents.interrupt(wrenId());
      await until(() => repos.delegations.get(id)?.status !== 'paused');
      await until(carryOnSent);
    });

    it("waits while its engine's cap of tasks out is full", async () => {
      const id = await limitedTask();
      const others = Array.from({ length: DEFAULT_ENGINE_CAP }, (_, i) =>
        repos.delegations.create({
          leadAgentId: majordomo.id,
          workerAgentId: repos.agents.create({ roomId: workshop.id, name: `Busy ${i}`, engine: 'claude' }).id,
          goalId: 'g',
          task: 't',
        }),
      );
      due(id);
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('paused');
      expect(() => lead.resumeNow(id)).toThrow(
        `Wren can't carry on now: Fake engine's ${DEFAULT_ENGINE_CAP} tasks out are taken.`,
      );
      repos.delegations.finish(others[0]!.id, 'done', null);
      lead.resumePaused();
      expect(repos.delegations.get(id)?.status).toBe('running');
    });

    it('keeps the agent for its paused task until it is cancelled', async () => {
      const id = await limitedTask();
      await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Something else' })).rejects.toThrow(
        `kept for its paused task (delegation ${id})`,
      );
      await expect(run('cancel', { agent: 'Wren' })).resolves.toBe(
        "Cancelled the paused task: it won't carry on.",
      );
      expect(repos.delegations.get(id)).toMatchObject({ status: 'cancelled', resumeAt: null });
      expect(repos.delegations.paused()).toEqual([]);
      await expect(lead.delegate({ direct: true, agent: 'Wren', task: 'Something else' })).resolves.toContain(
        'Delegated',
      );
    });

    it('ends a paused task whose agent was archived', async () => {
      const id = await limitedTask();
      await agents.archive(wrenId());
      lead.resumePaused();
      expect(repos.delegations.get(id)).toMatchObject({ status: 'cancelled', resumeAt: null });
      await until(() =>
        fromApp().some(
          (b) =>
            b.type === 'user' &&
            b.text.startsWith(`Wren's paused task (delegation ${id}) on ME-9 won't carry on`),
        ),
      );
    });

    it('tells the majordomo when the person has a paused task carry on from its menu', async () => {
      const id = await limitedTask();
      expect(lead.resumeTaskOf(wrenId())).toContain(`Wren carries on with its task (delegation ${id})`);
      await until(() =>
        fromApp().some(
          (b) =>
            b.type === 'user' &&
            b.text.startsWith('The person had paused work carry on now') &&
            b.text.includes(`delegation ${id}`),
        ),
      );
      await until(() => lead.check(id).status === 'done');
    });

    it('pauses a running task with pause_task until the 5-hour reset, and carries it on now with resume_task', async () => {
      const out = await lead.delegate({ direct: true, room: 'Workshop', name: 'Wren', task: PROMPTS.long });
      const id = delegationId(out);
      await until(() => agents.isBusy(wrenId()));
      await expect(run('pause_task', { agent: 'Wren' })).rejects.toThrow(
        /hasn't reported when its usage limit resets/,
      );
      const reset = Date.now() + 2 * HOUR;
      limits = [{ window: '5-hour', leftPercent: 40, resetsAt: reset }];
      await expect(run('pause_task', { agent: 'Wren' })).resolves.toContain(
        `Paused Wren's task (delegation ${id}). It carries on at about`,
      );
      expect(repos.delegations.get(id)).toMatchObject({ status: 'paused', resumeAt: reset });
      await until(() => !agents.isBusy(wrenId()));
      expect(repos.delegations.get(id)?.status).toBe('paused');

      await expect(run('resume_task', { agent: 'Wren' })).resolves.toContain(
        `Wren carries on with its task (delegation ${id})`,
      );
      expect(repos.delegations.get(id)?.status).toBe('running');
      await until(carryOnSent);
      await until(() => lead.check(id).status === 'done');
      expect(() => lead.resumeTaskOf(wrenId())).toThrow('Wren has no paused task.');
    });
  });

  it("adds to an agent's running task with add_to_task, and refuses once it ended", async () => {
    const addToTask = (args: Record<string, unknown>) =>
      lead
        .tools()
        .find((t) => t.name === 'add_to_task')!
        .run(args, toolCall());
    const out = await lead.delegate({ direct: true, room: 'Workshop', name: 'Wren', task: PROMPTS.long });
    const id = delegationId(out);
    await until(() => agents.isBusy(wrenId()));
    await expect(addToTask({ agent: 'Wren', text: 'Stop at 200.' })).resolves.toBe(
      `Added to Wren's task (delegation ${id}).`,
    );
    expect(transcript(wrenId())).toContainEqual(
      expect.objectContaining({ type: 'user', text: 'Stop at 200.', from: 'Majordomo' }),
    );
    expect(repos.delegations.get(id)).toMatchObject({ status: 'running' });
    await lead.cancel(id);
    await expect(addToTask({ delegationId: id, text: 'And another thing' })).rejects.toThrow(
      `Delegation ${id} isn't running (it's cancelled).`,
    );
    await expect(addToTask({ agent: 'Wren', text: 'And another thing' })).rejects.toThrow(
      /has no task running/,
    );
  });

  it('stops handing out tasks after the per-goal limit, until the person speaks again', async () => {
    for (let i = 0; i < 10; i++) {
      const d = repos.delegations.create({
        leadAgentId: majordomo.id,
        workerAgentId: `w${i % 3}`,
        goalId: 'none',
        task: 't',
      });
      repos.delegations.finish(d.id, 'done', 'ok');
    }
    await expect(lead.delegate({ direct: true, room: 'Workshop', task: 'One more' })).rejects.toThrow(
      /report back to the person/,
    );
    await agents.send(majordomo.id, PROMPTS.hello);
    await expect(lead.delegate({ direct: true, room: 'Workshop', task: 'New goal' })).resolves.toContain(
      'Delegated',
    );
  });

  /** Fills the engine's turn cap with work the person started, so a delegated agent waits. */
  async function fillTurnCap(): Promise<Agent[]> {
    const busy: Agent[] = [];
    for (let i = 0; i < DEFAULT_ENGINE_CAP; i++) {
      const a = await agents.create({ roomId: workshop.id, name: `Busy ${i}` });
      await agents.send(a.id, PROMPTS.long);
      busy.push(a);
    }
    return busy;
  }

  it('closes a delegation whose agent is interrupted while still queued', async () => {
    await fillTurnCap();
    const out = await lead.delegate({ direct: true, room: 'Garden', name: 'Wren', task: 'Later' });
    const wren = agents.list().find((a) => a.name === 'Wren') as Agent;
    expect(repos.agents.get(wren.id)?.status).toBe('queued');
    await agents.interrupt(wren.id);
    expect(lead.check(delegationId(out)).status).toBe('cancelled');
    for (const a of agents.list()) await agents.interrupt(a.id);
  });

  it('closes a delegation whose queued agent then fails to start', async () => {
    const busy = await fillTurnCap();
    const out = await lead.delegate({ direct: true, room: 'Garden', name: 'Wren', task: 'Later' });
    loginOk = false; // its session can't start once a slot frees
    await agents.interrupt(busy[0]?.id ?? '');
    await until(() => lead.check(delegationId(out)).status === 'failed');
    for (const a of busy) await agents.interrupt(a.id);
  });

  it('needs a room or an agent, and names that exist', async () => {
    await expect(lead.delegate({ task: 'x' })).rejects.toThrow(/which room/);
    await expect(lead.delegate({ room: 'Attic', task: 'x' })).rejects.toThrow(/No room called "Attic"/);
    await expect(lead.delegate({ agent: 'Nobody', task: 'x' })).rejects.toThrow(/No agent called/);
  });

  it('finds a room by its name whatever the case, spacing or Unicode form, and tells apart ones from before names were unique', async () => {
    const cafe = repos.rooms.create({ name: 'Café Two', kind: 'repo', path: join(dir, 'cafe') });
    await agents.create({ roomId: garden.id, name: 'Pip' });
    // Found, it gets as far as the agent being in another room. Decomposed é, as in a macOS folder name.
    await expect(lead.delegate({ room: '  café   TWO ', agent: 'Pip', task: 'x' })).rejects.toThrow(
      'Pip lives in Garden, not Café Two',
    );
    const twin = repos.rooms.create({ name: 'café two', kind: 'repo', path: join(dir, 'cafe2') });
    const err = await lead.delegate({ room: 'Café Two', task: 'x' }).catch((e: Error) => e.message);
    expect(err).toContain('More than one room is called "Café Two"');
    expect(err).toContain(`${cafe.id} (${cafe.path})`);
    expect(err).toContain(`${twin.id} (${twin.path})`);
  });

  describe('telling the majordomo what the app did', () => {
    const fromApp = () =>
      transcript(majordomo.id).filter((b) => b.type === 'user' && b.from === 'Two Maggots Estate');

    it('as from the agent, from the app when there is none, and never about the majordomo itself', async () => {
      const pip = await agents.create({ roomId: workshop.id, name: 'Pip' });
      lead.tellAbout(pip.id, 'Stopped PID 9, left running after its session ended.');
      await until(() => transcript(majordomo.id).some((b) => b.type === 'user' && b.from === 'Pip'));
      lead.tellAbout(null, 'Stopped PID 10, left running from a worktree.');
      await until(() => fromApp().length === 1);
      lead.tellAbout(majordomo.id, 'Stopped PID 11.');
      await new Promise((r) => setTimeout(r, 30));
      expect(
        transcript(majordomo.id).filter(
          (b) => b.type === 'user' && 'text' in b && /PID 11/.test(String(b.text)),
        ),
      ).toEqual([]);
    });
  });

  describe('dev-server tools', () => {
    let calls: string[];
    let running: Set<string>;
    let withDev: LeadService;
    const devTool = (name: string, args: Record<string, unknown> = {}) =>
      withDev
        .tools()
        .find((t) => t.name === name)!
        .run(args, toolCall());

    beforeEach(() => {
      calls = [];
      running = new Set();
      const devServers = {
        list: () => [...running].map((agentId) => ({ agentId, url: 'http://localhost:4400' })),
        get: (agentId: string, name = 'dev') =>
          running.has(agentId) && name === 'dev' ? { agentId } : undefined,
        ofAgent: (agentId: string) => (running.has(agentId) ? [{ agentId }] : []),
        start: async (agentId: string, how: string) => {
          calls.push(`start ${agentId} ${how}`);
          running.add(agentId);
          return { agentName: agents.get(agentId)!.name, url: 'http://localhost:4400' };
        },
        stop: async (agentId: string, name?: string) => {
          calls.push(`stop ${agentId}${name ? ` ${name}` : ''}`);
          running.delete(agentId);
        },
        stopRoom: async (roomId: string) => {
          calls.push(`room ${roomId}`);
        },
      };
      withDev = new LeadService({
        agents,
        repos,
        rooms: new RoomRegistry(repos.rooms),
        devServers: devServers as unknown as DevServerService,
      });
    });

    it('come after the background tools, only with dev servers', () => {
      const names = withDev.tools().map((t) => t.name);
      expect(names.slice(names.indexOf('stop_background') + 1, names.indexOf('about_issue'))).toEqual([
        'list_dev_servers',
        'start_dev_server',
        'stop_dev_server',
      ]);
    });

    it('start switches the room’s server to the agent’s, and stop takes an agent or a room', async () => {
      const pip = await agents.create({ roomId: workshop.id, name: 'Pip' });
      expect(await devTool('start_dev_server', { agent: 'pip' })).toBe(
        "Pip's dev server answers at http://localhost:4400.",
      );
      expect(JSON.parse(await devTool('list_dev_servers'))).toEqual([
        { agentId: pip.id, url: 'http://localhost:4400' },
      ]);
      expect(await devTool('stop_dev_server', { agent: 'Pip', name: 'watch' })).toBe(
        'Pip has no "watch" running.',
      );
      expect(await devTool('stop_dev_server', { agent: 'Pip', name: 'dev' })).toBe('Stopped Pip\'s "dev".');
      expect(await devTool('stop_dev_server', { agent: 'Pip' })).toBe('Pip has nothing running.');
      running.add(pip.id);
      expect(await devTool('stop_dev_server', { agent: 'Pip' })).toBe("Stopped Pip's processes.");
      expect(await devTool('stop_dev_server', { room: 'workshop' })).toBe(
        'Stopped the processes in Workshop.',
      );
      await expect(devTool('stop_dev_server', {})).rejects.toThrow('Give agent or room.');
      expect(calls).toEqual([
        `start ${pip.id} switch`,
        `stop ${pip.id} dev`,
        `stop ${pip.id}`,
        `room ${workshop.id}`,
      ]);
    });

    it('won’t run the majordomo’s own dev server', async () => {
      await expect(devTool('start_dev_server', { agent: majordomo.id })).rejects.toThrow(/No agent called/);
    });
  });
});

describe('LeadService with more than one engine', () => {
  let dir: string;
  let repos: Repos;
  let agents: AgentManager;
  let lead: LeadService;
  let agyReady: boolean;
  let claudeCap: number;

  beforeEach(() => {
    claudeCap = DEFAULT_ENGINE_CAP;
    dir = mkdtempSync(join(tmpdir(), 'estate-lead-engines-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    agyReady = true;
    const rooms = new RoomRegistry(repos.rooms);
    rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: {
        claude: new FakeEngine(),
        antigravity: new AntigravityEngine({
          platform: 'win32',
          transport: fakeAcpAgent(),
        }),
      },
      loginStatus: (engine) =>
        engine === 'antigravity' && !agyReady
          ? { ok: false, detail: 'Not signed in.' }
          : { ok: true, detail: 'ok' },
      leadDir: join(dir, 'majordomo'),
      cap: (engine) => (engine === 'claude' ? claudeCap : DEFAULT_ENGINE_CAP),
    });
    lead = new LeadService({ agents, repos, rooms });
    agents.setLeadTools(() => lead.tools());
    agents.ensureLead();
  });

  afterEach(async () => {
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('hands a task to a new agent on the engine asked for, which reports back', async () => {
    const out = await lead.delegate({
      room: 'Garden',
      task: PROMPTS.hello,
      engine: 'antigravity',
      phase: 'plan',
    });
    const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
    expect(pip.engine).toBe('antigravity');
    await until(() => lead.check(delegationIdOf(out)).status === 'done');
    expect(lead.listAgents()).toEqual([expect.objectContaining({ name: 'Pip', engine: 'antigravity' })]);
    const listed = JSON.parse(await runTool(lead, 'list_agents')) as {
      engines: Array<{ id: string; ready: boolean }>;
    };
    expect(listed.engines.map((e) => [e.id, e.ready])).toEqual([
      ['claude', true],
      ['antigravity', true],
    ]);
  });

  it('reads an Antigravity agent’s chat, in a workspace room, as it reads a Claude agent’s', async () => {
    const garden = repos.rooms.list()[0]!;
    const moss = await agents.create({ roomId: garden.id, name: 'Moss', engine: 'antigravity' });
    await agents.send(moss.id, PROMPTS.hello);
    await until(() => repos.messages.list(moss.id).some((m) => m.body.type === 'turn_end'));
    const tool = lead.tools().find((t) => t.name === 'read_chat')!;
    expect(JSON.parse(await tool.run({ agent: 'Moss' }, toolCall()))).toMatchObject({
      agent: 'Moss',
      room: 'Garden',
      engine: 'antigravity',
      entries: [
        { kind: 'said', who: 'The person', text: PROMPTS.hello },
        { kind: 'said', who: 'Moss', text: 'pong' },
      ],
    });
  });

  it("won't use an agent on a different engine, or one that isn't signed in", async () => {
    const garden = repos.rooms.list()[0]!;
    await agents.create({ roomId: garden.id, name: 'Moss' });
    await expect(lead.delegate({ agent: 'Moss', task: 'x', engine: 'antigravity' })).rejects.toThrow(
      /Moss runs on Fake engine, not Antigravity/,
    );
    agyReady = false;
    await expect(lead.delegate({ room: 'Garden', task: 'x', engine: 'antigravity' })).rejects.toThrow(
      /Antigravity isn't ready: Not signed in/,
    );
    expect(
      agents
        .list()
        .filter((a) => a.role !== 'lead')
        .map((a) => a.name),
    ).toEqual(['Moss']);
  });

  it('takes the tasks out per engine from its cap setting', async () => {
    const garden = repos.rooms.list()[0]!;
    const lead_ = agents.lead()!;
    claudeCap = 1;
    const a = await agents.create({ roomId: garden.id, name: 'Pip' });
    repos.delegations.create({ leadAgentId: lead_.id, workerAgentId: a.id, goalId: 'earlier', task: 't' });
    await expect(lead.delegate({ direct: true, room: 'Garden', task: 'x' })).rejects.toThrow(
      /^1 Fake engine task is already out/,
    );
    // Raised: there's room again, with nothing else changed.
    claudeCap = 2;
    await expect(lead.delegate({ direct: true, room: 'Garden', task: PROMPTS.hello })).resolves.toContain(
      'Delegated',
    );
  });

  it('caps the tasks out per engine: a full Claude still lets Antigravity plan', async () => {
    const garden = repos.rooms.list()[0]!;
    const lead_ = agents.lead()!;
    for (let i = 0; i < DEFAULT_ENGINE_CAP; i++) {
      const a = await agents.create({ roomId: garden.id, name: `Claude ${i}` });
      repos.delegations.create({ leadAgentId: lead_.id, workerAgentId: a.id, goalId: 'earlier', task: 't' });
    }
    const full = new RegExp(`${DEFAULT_ENGINE_CAP} Fake engine tasks are already out`);
    await expect(lead.delegate({ room: 'Garden', task: 'x', phase: 'plan' })).rejects.toThrow(full);
    await expect(lead.delegate({ direct: true, room: 'Garden', task: 'x' })).rejects.toThrow(full);

    // `plan` asks each engine on its own: Claude is refused, Antigravity still plans.
    const out = await lead.plan({ task: PROMPTS.hello, room: 'Garden' });
    expect(out).toMatch(new RegExp(`Fake engine couldn't be asked: ${full.source}`));
    expect(out).toContain('(Antigravity)');
    const agy = repos.delegations
      .list({ status: 'running' })
      .find((d) => repos.agents.get(d.workerAgentId)?.engine === 'antigravity');
    expect(agy).toBeDefined();
    await until(() => lead.check(agy!.id).status === 'done');
  });

  it('refuses an engine the app has no adapter for', async () => {
    const garden = repos.rooms.list()[0]!;
    await expect(agents.create({ roomId: garden.id, name: 'Rex', engine: 'codex' })).rejects.toThrow(
      /codex isn't available/,
    );
  });
});

const delegationIdOf = (out: string) => /Delegation id: (\S+)/.exec(out)?.[1] as string;

async function runTool(lead: LeadService, name: string): Promise<string> {
  const tool = lead.tools().find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run({}, toolCall());
}
