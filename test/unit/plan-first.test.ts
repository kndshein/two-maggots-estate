import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { AntigravityEngine } from '../../src/core/engines/antigravity/engine';
import { EventHub } from '../../src/core/events/event-hub';
import { LeadService } from '../../src/core/lead/lead-service';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { Agent, Decision, IssueRef, MessageBody } from '../../src/shared/models';
import { fakeAcpAgent } from '../fakes/fake-acp-agent';
import { FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';
import { toolCall } from '../fakes/tool-call';
import { AGENT_NAMES } from '../../src/core/agents/names';
import { fakeNameModel } from '../fakes/fake-names';

async function until(pred: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ISSUE: IssueRef = {
  id: 'GRN-42',
  title: 'Build header',
  url: 'https://linear.app/x/issue/GRN-42/build-header',
};

describe('plan first, then Claude works', () => {
  let dir: string;
  let repos: Repos;
  let agents: AgentManager;
  let lead: LeadService;
  let majordomo: Agent;
  let agyReady: boolean;
  let answer: string;
  /** The decisions the majordomo's replies leave to the person (Needs-you hears these). */
  let comparing: Decision[];
  /** The message that raised each, as LeadService passes it on. */
  let raisedBy: Array<string | undefined>;
  let nameModel: ReturnType<typeof fakeNameModel>;
  /** Asks of the name model wait on it; `asking`: one is waiting or done. */
  let modelGate: Promise<void>;
  let asking: boolean;
  let claude: FakeEngine;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-plan-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    agyReady = true;
    answer = 'Go with Pip.';
    comparing = [];
    raisedBy = [];
    nameModel = fakeNameModel();
    modelGate = Promise.resolve();
    asking = false;
    const rooms = new RoomRegistry(repos.rooms);
    rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: {
        claude: (claude = new FakeEngine()),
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
      names: {
        ask: async (prompt, system) => {
          asking = true;
          await modelGate;
          return nameModel.ask(prompt, system);
        },
        size: 2,
      },
    });
    lead = new LeadService({
      agents,
      repos,
      rooms,
      ask: async () => answer,
      decisions: {
        coming: (_id, d, by) => {
          comparing.push(d);
          raisedBy.push(by.raisedBy);
          return 'd1';
        },
        asking: () => [],
        hasComing: () => comparing.length > 0,
        open: () => [],
        decided: () => {},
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

  const fromWorkers = () =>
    repos.messages
      .list(majordomo.id)
      .map((m) => m.body)
      .filter((b): b is Extract<MessageBody, { type: 'user' }> => b.type === 'user' && Boolean(b.from));
  const worker = (engine: string) =>
    agents.list().find((a) => a.role !== 'lead' && a.engine === engine) as Agent;
  const personSays = (text: string) => agents.send(majordomo.id, text);
  /** The majordomo matches their latest message to Garden, as about_issue does. */
  const aboutGarden = async (text: string) => {
    const said = () =>
      repos.messages.list(majordomo.id).findLast((m) => m.body.type === 'user' && m.body.text === text);
    await until(() => Boolean(said()), 5000);
    repos.links.setAbout(said()!.id, [{ roomId: repos.rooms.list()[0]!.id }]);
  };
  /** The majordomo's turn after the latest report ended: its comparison is shown. */
  const majordomoReplied = () =>
    until(() => {
      const msgs = repos.messages.list(majordomo.id);
      const report = msgs.findLastIndex((m) => m.body.type === 'user' && Boolean(m.body.from));
      return report >= 0 && msgs.slice(report).some((m) => m.body.type === 'turn_end');
    });

  it('asks a Claude and an Antigravity agent for a plan, and reports once, with both', async () => {
    const out = await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
    expect(out).toMatch(/Asked for a plan from Pip \(Fake engine\)/);
    expect(out).toMatch(/Asked for a plan from Moss \(Antigravity\)/);
    // Each was told to plan only.
    for (const e of ['claude', 'antigravity']) {
      expect(repos.messages.list(worker(e).id)[0]?.body).toMatchObject({
        type: 'user',
        text: expect.stringMatching(/Add a footer[\s\S]*Plan only, don't do it yet/),
      });
    }
    await until(() => fromWorkers().length === 1);
    await new Promise((r) => setTimeout(r, 30));
    const [report] = fromWorkers();
    expect(fromWorkers()).toHaveLength(1);
    expect(report?.text).toMatch(/The plans are in for: Add a footer/);
    // From both, not just the last to finish.
    expect(report?.from).toBe('Pip & Moss');
    // And which agents, so the chat can add their rooms.
    expect(report?.fromAgentIds).toEqual([worker('claude').id, worker('antigravity').id]);
    expect(report?.text).toMatch(/## Fake engine: Pip/);
    expect(report?.text).toMatch(/## Antigravity: Moss/);
  });

  it('reports with a plan what the person told its planner meanwhile', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
    await agents.send(worker('claude').id, 'Keep it to one line');
    await until(() => fromWorkers().length === 1);
    const parts = fromWorkers()[0]!.text.split('\n## ');
    expect(parts.find((p) => p.startsWith('Fake engine: Pip'))).toMatch(
      /the person spoke to Pip directly[\s\S]*Keep it to one line/,
    );
    expect(parts.find((p) => p.startsWith('Antigravity: Moss'))).not.toContain('Keep it to one line');
  });

  it('reports each plan whole, so collect leaves it out unless asked', async () => {
    const task = `Add a footer ${'x'.repeat(10_000)}`;
    await lead.plan({ room: 'Garden', task });
    await until(() => fromWorkers().length === 1);
    const [report] = fromWorkers();
    expect(report?.text).toContain(task);
    expect(report?.text).not.toMatch(/Cut at/);
    const [d] = repos.delegations.list({ workerAgentId: worker('claude').id });
    await until(() => repos.delegations.get(d!.id)?.reportedAt !== null);
    expect((await lead.collect(d!.id)).answer).not.toContain(task);
    expect((await lead.collect(d!.id, { full: true })).answer).toContain(task);
  });

  it('cuts only a runaway plan, and says so', async () => {
    await lead.plan({ room: 'Garden', task: `Add a footer ${'x'.repeat(45_000)}` });
    await until(() => fromWorkers().length === 1);
    expect(fromWorkers()[0]?.text).toMatch(
      /Cut at 40,000 of \d[\d,]* characters: collect with full: true for the rest\./,
    );
  });

  it('plans with Claude alone when Antigravity isn’t ready, and says so', async () => {
    agyReady = false;
    const out = await lead.plan({ room: 'Garden', task: 'Add a footer' });
    expect(out).toMatch(/Antigravity isn't ready \(Not signed in\.\)/);
    expect(
      agents
        .list()
        .filter((a) => a.role !== 'lead')
        .map((a) => a.engine),
    ).toEqual(['claude']);
  });

  it('starts work only after the person replies to the plan, and only with Claude', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    await until(() => fromWorkers().length === 1);
    const pip = worker('claude');
    const moss = worker('antigravity');

    // Not before the person has answered.
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays("Go with Claude's plan.");
    await aboutGarden("Go with Claude's plan.");
    await expect(lead.delegate({ agent: moss.id, task: 'Build it' })).rejects.toThrow(
      /Work goes to Claude agents only/,
    );
    await expect(lead.delegate({ room: 'Garden', task: 'Build it', engine: 'antigravity' })).rejects.toThrow(
      /Work goes to Claude agents only/,
    );
    // A new agent that planned nothing can't skip the plan either.
    await expect(lead.delegate({ room: 'Garden', task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('compares plans that arrive with another report in one reply, and counts the person’s choice after it', async () => {
    await personSays(PROMPTS.long);
    await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    const pip = worker('claude');
    await lead.delegate({ direct: true, room: 'Garden', task: 'Water the plants' });
    // Both wait while the majordomo replies, then go together.
    await until(() => agents.queued(majordomo.id).length === 2, 5000);
    await agents.interrupt(majordomo.id);
    await until(() => fromWorkers().length === 2);
    await majordomoReplied();
    const bodies = repos.messages.list(majordomo.id).map((m) => m.body);
    const first = bodies.findIndex((b) => b.type === 'user' && Boolean(b.from));
    // Both reports, then one reply.
    expect(bodies.slice(first, first + 2).every((b) => b.type === 'user' && b.from)).toBe(true);
    const replies = bodies.slice(first).filter((b) => b.type === 'turn_end' || b.type === 'user');
    expect(replies.map((b) => b.type)).toEqual(['user', 'user', 'turn_end']);
    expect(comparing).toEqual([
      {
        room: { id: pip.roomId, name: 'Garden' },
        question: 'Choose a plan for "Add a footer"',
        handOut: expect.any(String),
        plan: true,
      },
    ]);
    await new Promise((r) => setTimeout(r, 5));
    await personSays("Go with Claude's plan.");
    await aboutGarden("Go with Claude's plan.");
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('counts an answer from Needs-you as choosing the plan only when it answers the plan’s own decision', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    await until(() => fromWorkers().length === 1);
    const pip = worker('claude');
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    // Raised by the report of the plans, as it went into the majordomo's chat.
    const report = repos.messages.list(majordomo.id).find((m) => m.body.type === 'user' && !!m.body.from);
    expect(raisedBy).toEqual([report!.id]);
    const garden = { id: pip.roomId!, name: 'Garden' };
    const other = repos.needsYou.add(majordomo.id, {
      kind: 'decision',
      room: garden,
      question: 'Water the plants?',
    });
    const plans = repos.needsYou.add(majordomo.id, { kind: 'decision', ...comparing[0]! });
    await agents.send(majordomo.id, 'Yes', { answering: other.id });
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await agents.send(majordomo.id, "Claude's", { answering: plans.id });
    // It waits behind the majordomo's reply to the first, until that ends.
    await until(
      () => repos.messages.list(majordomo.id).some((m) => repos.links.answering(m.id) === plans.id),
      5000,
    );
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('a message from the person while the plan was still running doesn’t count as choosing it', async () => {
    await personSays('Also keep it small.');
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    const pip = worker('claude');
    await until(() => repos.delegations.list({ workerAgentId: pip.id })[0]?.status === 'done', 5000);
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
  });

  it('names the planners it makes from standby once the app’s own run out, made up when none are left', async () => {
    const garden = repos.rooms.list()[0]!;
    for (const name of AGENT_NAMES)
      repos.agents.archive(repos.agents.create({ roomId: garden.id, name, engine: 'claude' }).id);
    // One on standby (and one given since, passed over): the other planner's is made up.
    repos.namePool.add('plants', ['Pip', 'Quillwort']);
    const call = toolCall();
    const out = await lead
      .tools()
      .find((t) => t.name === 'plan')!
      .run({ room: 'Garden', task: 'Add a footer', issue: ISSUE }, call);
    expect(out).toMatch(/Asked for a plan from Quillwort \(Fake engine\)/);
    expect(out).toMatch(/Asked for a plan from Made[a-z]+ \(Antigravity\)/);
    expect(call.ids).toEqual({
      roomIds: [garden.id],
      agentIds: [worker('claude').id, worker('antigravity').id],
    });
  });

  describe('with the app’s own names all used, offline, and one name on standby', () => {
    let garden: string;
    beforeEach(() => {
      garden = repos.rooms.list()[0]!.id;
      for (const name of AGENT_NAMES)
        repos.agents.archive(repos.agents.create({ roomId: garden, name, engine: 'claude' }).id);
      repos.namePool.add('plants', ['Quillwort']);
      nameModel.fail = new Error('fetch failed');
    });

    it('fails the whole plan when a planner can’t get a name, asking neither and counting nothing', async () => {
      await expect(lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE })).rejects.toThrow(
        /^No name is free for a new agent: .*\(fetch failed\)/,
      );
      expect(agents.list().filter((a) => a.role !== 'lead')).toEqual([]);
      expect(repos.delegations.list({})).toEqual([]);
      expect(repos.delegations.issuesInFlight(garden)).toEqual([]);
      // The name held for the first planner is back on standby for next time.
      expect(repos.namePool.list('plants')).toEqual(['Quillwort']);
    });

    it('still plans with free crew agents, which need no name', async () => {
      repos.agents.create({ roomId: garden, name: 'Quillwort', engine: 'claude' });
      repos.agents.create({ roomId: garden, name: 'Sundew', engine: 'antigravity' });
      const out = await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
      expect(out).toMatch(/Asked for a plan from Quillwort \(Fake engine\)/);
      expect(out).toMatch(/Asked for a plan from Sundew \(Antigravity\)/);
    });

    it('doesn’t hand the plan to a crew agent archived while the other planner’s name was being made', async () => {
      repos.namePool.remove('plants', ['Quillwort']);
      nameModel.fail = undefined;
      const crew = repos.agents.create({ roomId: garden, name: 'Quillwort', engine: 'claude' });
      let openGate = () => undefined as void;
      modelGate = new Promise((r) => (openGate = r));
      const plan = lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
      await until(() => asking);
      await agents.archive(crew.id);
      openGate();
      const out = await plan;
      expect(out).toMatch(/Fake engine couldn't be asked: Quillwort is archived now\./);
      expect(out).toMatch(/Asked for a plan from Made[a-z]+ \(Antigravity\)/);
      expect(repos.delegations.list({}).map((d) => d.workerAgentId)).toEqual([worker('antigravity').id]);
    });
  });

  const STARTS =
    /GRN-42 starts now: if it hasn't started in Linear \(unstarted or backlog\), set it to its team's started status\./g;

  it('tells the majordomo once that an issue starts, when its planning starts', async () => {
    const plan = await lead.plan({ room: 'Garden', task: 'Plan it', issue: ISSUE });
    // Once for the round, not per planner.
    expect(plan.match(STARTS)).toHaveLength(1);
    await until(() => fromWorkers().length === 1);
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays("Go with Pip's plan.");
    await aboutGarden("Go with Pip's plan.");
    // It's in flight already: a follow-up and the work don't say it again.
    const work = await lead.delegate({ agent: worker('claude').id, task: PROMPTS.hello, issue: ISSUE });
    expect(work).toMatch(/^Delegated to Pip/);
    expect(work).not.toMatch(/starts now/);
  });

  it('tells the majordomo an issue starts when it is first named on a plan with no issue', async () => {
    const plan = await lead.delegate({ room: 'Garden', task: 'Plan it', phase: 'plan' });
    expect(plan).not.toMatch(/starts now/);
    await until(() => fromWorkers().length === 1);
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Go ahead, for GRN-42.');
    await aboutGarden('Go ahead, for GRN-42.');
    const work = await lead.delegate({ agent: worker('claude').id, task: PROMPTS.hello, issue: ISSUE });
    expect(work.match(STARTS)).toHaveLength(1);
  });

  it('asks an agent a question that changes nothing, on no issue, and never counts it', async () => {
    await expect(
      lead.delegate({ room: 'Garden', task: 'Where is the header?', phase: 'ask', issue: ISSUE }),
    ).rejects.toThrow(/A question isn't on an issue/);
    const out = await lead.delegate({
      room: 'Garden',
      task: 'Where is the header?',
      phase: 'ask',
      engine: 'antigravity',
    });
    expect(out).toMatch(/^Asked \w+ \(Antigravity\) in Garden/);
    expect(repos.messages.list(worker('antigravity').id)[0]?.body).toMatchObject({
      type: 'user',
      text: expect.stringMatching(/Where is the header\?[\s\S]*Answer only: don't edit files/),
    });
    expect(repos.delegations.issuesInFlight(repos.rooms.list()[0]!.id)).toEqual([]);
    await until(() => fromWorkers().length === 1);
    expect(fromWorkers()[0]?.text).toMatch(/finished the question/);
  });

  it('a reply queued while the comparison was being written doesn’t count, though it arrives after', async () => {
    const garden = repos.rooms.list()[0]!;
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const d = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 'Plan',
      phase: 'plan',
    });
    repos.delegations.finish(d.id, 'done', 'Plan A');
    repos.messages.add(majordomo.id, { type: 'user', text: 'Pip finished the plan.', from: 'Pip' });
    repos.delegations.markReported([d.id], Date.now());
    const typed = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    repos.messages.add(majordomo.id, { type: 'turn_end', result: 'success' });
    // Delivered from the queue after the comparison ended, but written during it.
    repos.messages.add(majordomo.id, { type: 'user', text: 'Go with Pip.', queuedAt: typed });
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Yes, go with Pip.');
    await aboutGarden('Yes, go with Pip.');
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('lets a short, direct command through, to Claude only', async () => {
    await expect(lead.delegate({ room: 'Garden', task: PROMPTS.hello, direct: true })).resolves.toMatch(
      /Delegated to Pip/,
    );
    await expect(
      lead.delegate({ room: 'Garden', task: 'x', engine: 'antigravity', direct: true }),
    ).rejects.toThrow(/Claude agents only/);
  });

  it('follow-up questions go to the agent that planned, as plans; Antigravity can answer them', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    await until(() => fromWorkers().length === 1);
    const moss = worker('antigravity');
    await expect(
      lead.delegate({ agent: moss.id, task: 'Why not a sticky footer?', phase: 'plan' }),
    ).resolves.toMatch(/Asked for a plan from Moss/);
    await until(() => fromWorkers().length === 2);
    expect(fromWorkers()[1]?.text).toMatch(/Moss finished the plan/);
  });

  it('a reply sent before every plan was in doesn’t count as choosing', async () => {
    const garden = repos.rooms.list()[0]!;
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const moss = await agents.create({ roomId: garden.id, name: 'Moss', engine: 'antigravity' });
    const plan = (workerAgentId: string) =>
      repos.delegations.create({
        leadAgentId: majordomo.id,
        workerAgentId,
        goalId: 'g',
        task: 'Plan',
        phase: 'plan',
        planGroup: 'grp',
      });
    const mine = plan(pip.id);
    const theirs = plan(moss.id);
    repos.delegations.finish(mine.id, 'done', 'Plan A');
    // Pip's plan is in, Moss's isn't, and the person writes.
    await new Promise((r) => setTimeout(r, 5));
    await personSays('How is it going?');
    // Its reply to that ends before the plans reach it.
    await until(() => repos.messages.list(majordomo.id).some((m) => m.body.type === 'turn_end'));
    await new Promise((r) => setTimeout(r, 5));
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    repos.delegations.finish(theirs.id, 'done', 'Plan B');
    // Both in, but the comparison hasn't reached the majordomo yet.
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    repos.messages.add(majordomo.id, { type: 'user', text: 'The plans are in.', from: 'Moss' });
    repos.delegations.markReported([mine.id, theirs.id], Date.now());
    // It reached the majordomo, and the person writes while it's still comparing them.
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Also keep it small.');
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    // The comparison is shown; the person hasn't replied since.
    repos.messages.add(majordomo.id, { type: 'turn_end', result: 'success' });
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Go with Pip.');
    await aboutGarden('Go with Pip.');
    // It may wait in the majordomo's queue: the majordomo only acts on it once it's in.
    await until(() =>
      repos.messages.list(majordomo.id).some((m) => m.body.type === 'user' && m.body.text === 'Go with Pip.'),
    );
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('an older plan, or one for another issue, doesn’t open the way to work', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
    await until(() => fromWorkers().length === 1);
    await personSays('Thanks.');
    const pip = worker('claude');
    const other: IssueRef = { ...ISSUE, id: 'GRN-50', title: 'Other' };
    await expect(lead.delegate({ agent: pip.id, task: 'Build it', issue: other })).rejects.toThrow(
      /seen a plan and replied/,
    );
    // A newer plan on the issue that failed hides the older, finished one.
    const latest = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 'Plan again',
      phase: 'plan',
      issue: ISSUE,
    });
    repos.delegations.finish(latest.id, 'failed', null);
    await expect(lead.delegate({ agent: pip.id, task: 'Build it', issue: ISSUE })).rejects.toThrow(
      /seen a plan and replied/,
    );
  });

  it('a plan group whose other planner failed still opens the way, on the plan that came in', async () => {
    const garden = repos.rooms.list()[0]!;
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const moss = await agents.create({ roomId: garden.id, name: 'Moss', engine: 'antigravity' });
    const plan = (workerAgentId: string) =>
      repos.delegations.create({
        leadAgentId: majordomo.id,
        workerAgentId,
        goalId: 'g',
        task: 'Plan',
        phase: 'plan',
        planGroup: 'grp',
        issue: ISSUE,
      });
    const mine = plan(pip.id);
    // Moss's plan is the issue's latest, and it failed.
    const theirs = plan(moss.id);
    repos.delegations.finish(mine.id, 'done', 'Plan A');
    repos.delegations.finish(theirs.id, 'failed', null);
    repos.messages.add(majordomo.id, { type: 'user', text: 'The plans are in.', from: 'Pip & Moss' });
    repos.delegations.markReported([mine.id, theirs.id], Date.now());
    repos.messages.add(majordomo.id, { type: 'turn_end', result: 'success' });
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Go with Pip.');
    await aboutGarden('Go with Pip.');
    await until(() =>
      repos.messages.list(majordomo.id).some((m) => m.body.type === 'user' && m.body.text === 'Go with Pip.'),
    );
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello, issue: ISSUE })).resolves.toMatch(
      /Delegated to Pip/,
    );
  });

  it('an agent that planned two issues may do the first’s work once the person replied to both', async () => {
    const other: IssueRef = { ...ISSUE, id: 'GRN-50', title: 'Other' };
    await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
    await until(() => fromWorkers().length === 1);
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays("Go with Claude's plan.");
    await aboutGarden("Go with Claude's plan.");
    const pip = worker('claude');
    await lead.delegate({ phase: 'plan', agent: pip.id, task: 'Plan the other', issue: other });
    await until(() => fromWorkers().length === 2);
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays('That one too.');
    await aboutGarden('That one too.');
    // Its latest plan is on GRN-50, but GRN-42's own latest plan was answered.
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello, issue: ISSUE })).resolves.toMatch(
      /Delegated to Pip/,
    );
  });

  it('another Claude agent in the room may do the work the person chose', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
    await until(() => fromWorkers().length === 1);
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    const pip = worker('claude');
    const fern = await agents.create({ roomId: repos.rooms.list()[0]!.id, name: 'Fern' });
    // Not before the person has answered, from any agent.
    await expect(lead.delegate({ agent: fern.id, task: 'Build it', issue: ISSUE })).rejects.toThrow(
      /seen a plan and replied/,
    );
    await personSays("Go with Claude's plan.");
    await aboutGarden("Go with Claude's plan.");
    await expect(lead.delegate({ agent: fern.id, task: PROMPTS.hello, issue: ISSUE })).resolves.toMatch(
      /Delegated to Fern/,
    );
    // Even with the planner archived.
    await until(() =>
      repos.delegations.list({ workerAgentId: fern.id }).every((d) => d.status !== 'running'),
    );
    await agents.archive(pip.id);
    await expect(lead.delegate({ agent: fern.id, task: PROMPTS.hello, issue: ISSUE })).resolves.toMatch(
      /Delegated to Fern/,
    );
  });

  it('an ask_papa answer doesn’t count as choosing: it may be about something else', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    await until(() => fromWorkers().length === 1);
    await until(() => repos.delegations.list().every((d) => d.reportedAt !== null));
    const pip = worker('claude');
    const askPapa = lead.tools().find((t) => t.name === 'ask_papa')!;
    await askPapa.run({ question: 'Which Harvest project?' }, toolCall());
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
  });

  it('sends plans lost to a quit again on the next start, and only then can work begin', async () => {
    const garden = repos.rooms.list()[0]!;
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    const plan = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 'Plan the footer',
      phase: 'plan',
      planGroup: 'lost',
    });
    // The plan came in, but the app quit before the majordomo was told.
    repos.delegations.finish(plan.id, 'done', 'Plan A: a sticky footer.');
    await personSays('Hi again.');
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    lead.resendLost();
    await until(() =>
      fromWorkers().some((b) => /The plans are in for: Plan the footer[\s\S]*sticky footer/.test(b.text)),
    );
    await until(() => repos.delegations.get(plan.id)?.reportedAt !== null);
    await new Promise((r) => setTimeout(r, 5));
    await majordomoReplied();
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Go with it.');
    await aboutGarden('Go with it.');
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('reports a plan group once, even when a cancel and the other plan end together', async () => {
    await lead.plan({ room: 'Garden', task: PROMPTS.long });
    const moss = worker('antigravity');
    const mossTask = repos.delegations.list({ workerAgentId: moss.id })[0]!;
    const pipSession = claude.sessions[claude.started.findIndex((o) => o.agentId === worker('claude').id)]!;
    const cancelling = lead.cancel(mossTask.id);
    // Pip's plan ends a tick after the cancel, as Moss's interrupt goes through.
    pipSession.finishLong();
    await cancelling;
    await until(() => fromWorkers().length >= 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(fromWorkers().filter((b) => /The plans are in/.test(b.text))).toHaveLength(1);
  });

  describe('counting toward the room’s limit', () => {
    const OTHER: IssueRef = { id: 'GRN-7', title: 'Fix footer', url: 'https://linear.app/x/issue/GRN-7' };
    const garden = () => repos.rooms.list()[0]!;
    const inFlight = () =>
      repos.delegations
        .issuesInFlight(garden().id)
        .map((f) => ({ key: f.issue?.id ?? 'draft', worked: f.worked }));
    const settled = () => until(() => repos.delegations.list().every((d) => d.status !== 'running'), 5000);
    const queuedIdOf = (out: string) => /Queued id: (\S+)/.exec(out)?.[1] as string;

    it('counts a plan round once, and the work that follows on its issue with it', async () => {
      await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
      expect(repos.delegations.list().filter((d) => d.phase === 'plan')).toHaveLength(2);
      expect(inFlight()).toEqual([{ key: 'GRN-42', worked: false }]);
      await until(() => fromWorkers().length === 1);
      await majordomoReplied();
      await new Promise((r) => setTimeout(r, 5));
      await personSays("Go with Claude's plan.");
      await aboutGarden("Go with Claude's plan.");
      await lead.delegate({ agent: worker('claude').id, task: PROMPTS.hello, issue: ISSUE });
      expect(inFlight()).toEqual([{ key: 'GRN-42', worked: true }]);
    });

    it('counts a plan with no issue, with its follow-ups, until its work names one', async () => {
      await lead.plan({ room: 'Garden', task: 'Add a footer' });
      expect(inFlight()).toEqual([{ key: 'draft', worked: false }]);
      await until(() => fromWorkers().length === 1);
      await settled();
      const pip = worker('claude');
      // A follow-up question to one planner is the same plan.
      await lead.delegate({ agent: pip.id, task: PROMPTS.hello, phase: 'plan' });
      await settled();
      expect(inFlight()).toEqual([{ key: 'draft', worked: false }]);
      await until(() => fromWorkers().length === 2);
      await majordomoReplied();
      await new Promise((r) => setTimeout(r, 5));
      await personSays("Go with Claude's plan.");
      await aboutGarden("Go with Claude's plan.");
      await lead.delegate({ agent: pip.id, task: PROMPTS.hello, issue: ISSUE });
      expect(inFlight()).toEqual([{ key: 'GRN-42', worked: true }]);
      // Every hand-out of that plan is now on the issue: done or released, it all stops counting.
      expect(repos.delegations.list().map((d) => [d.issue?.id, d.draft])).toEqual(
        repos.delegations.list().map(() => ['GRN-42', null]),
      );
    });

    it('gives a plan with no issue the issue a follow-up plan names once the person replied, so it counts once', async () => {
      // Pip worked on another issue before: the plan, not that, is what its session is on.
      await lead.delegate({ direct: true, room: 'Garden', task: PROMPTS.hello, issue: OTHER });
      await settled();
      lead.release({ issueId: OTHER.id }, 'person');
      const pip = worker('claude');
      await lead.plan({ room: 'Garden', task: 'Add a footer' });
      expect(repos.delegations.list({ workerAgentId: pip.id })[0]?.phase).toBe('plan');
      await until(() => fromWorkers().length === 1);
      await settled();
      await majordomoReplied();
      await new Promise((r) => setTimeout(r, 5));
      await personSays('It’s for GRN-42.');
      await aboutGarden('It’s for GRN-42.');
      const session = repos.agents.get(pip.id)?.sessionId;
      expect(session).toBeTruthy();
      await lead.delegate({ agent: pip.id, task: PROMPTS.hello, phase: 'plan', issue: ISSUE });
      expect(inFlight()).toEqual([{ key: 'GRN-42', worked: false }]);
      expect(
        repos.delegations
          .list()
          .filter((d) => d.phase === 'plan')
          .map((d) => [d.issue?.id, d.draft]),
      ).toEqual([
        ['GRN-42', null],
        ['GRN-42', null],
        ['GRN-42', null],
      ]);
      // Not a new issue for its session: it carries on with the plan.
      expect(repos.agents.get(pip.id)?.sessionId).toBe(session);
    });

    it('counts a plan on an issue on its own before the person replies to the plan with no issue', async () => {
      await lead.plan({ room: 'Garden', task: 'Add a footer' });
      await until(() => fromWorkers().length === 1);
      await settled();
      // An unrelated new task for the same agent mustn't take over the other plan.
      await lead.delegate({ agent: worker('claude').id, task: PROMPTS.hello, phase: 'plan', issue: ISSUE });
      expect(inFlight().map((f) => f.key)).toEqual(['draft', 'GRN-42']);
      expect(repos.delegations.list({ workerAgentId: worker('antigravity').id })[0]).toMatchObject({
        issue: null,
        draft: expect.any(String),
      });
    });

    it('stops counting a plan with no issue when it’s released, for good', async () => {
      await lead.plan({ room: 'Garden', task: 'Add a footer' });
      const [d] = repos.delegations.list({ workerAgentId: worker('antigravity').id });
      expect(lead.release({ delegationId: d!.id }, 'person')).toBe(
        'A plan with no issue (delegation ' + d!.id + ") no longer counts toward Garden's limit.",
      );
      expect(inFlight()).toEqual([]);
      expect(() => lead.release({ delegationId: d!.id }, 'person')).toThrow(
        /isn't part of anything in flight/,
      );
      await settled();
      // A follow-up to a released plan starts a new one.
      await lead.delegate({ agent: worker('claude').id, task: PROMPTS.hello, phase: 'plan' });
      expect(inFlight()).toEqual([{ key: 'draft', worked: false }]);
    });

    it('queues a plan when the room is full, lets one on an issue in flight through, and starts it when asked', async () => {
      repos.rooms.update(garden().id, { issueLimit: 1 });
      await lead.delegate({ direct: true, room: 'Garden', task: PROMPTS.hello, issue: OTHER });
      await settled();
      const out = await lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE });
      expect(out).toMatch(/Garden is full: 1 of 1 issues are in flight there \(GRN-7\), so this is queued/);
      const q = queuedIdOf(out);
      expect(repos.workQueue.list()).toMatchObject([
        { id: q, args: { tool: 'plan', task: 'Add a footer', issue: ISSUE } },
      ]);
      expect(repos.delegations.list().filter((d) => d.phase === 'plan')).toEqual([]);
      // With no issue it counts too, so it's queued after it.
      expect(await lead.plan({ room: 'Garden', task: 'Tidy up' })).toMatch(
        /so this is queued instead \(#2 in its queue\)/,
      );
      // On the issue in flight, it goes through.
      expect(await lead.plan({ room: 'Garden', task: 'Plan more', issue: OTHER })).toMatch(
        /Asked for a plan from/,
      );
      await settled();
      await expect(lead.startQueued(q, { by: 'person' })).rejects.toThrow(/Garden is full/);
      expect(repos.workQueue.list()).toHaveLength(2);

      lead.release({ issueId: OTHER.id }, 'person');
      const started = await lead.startQueued(q, { by: 'person' });
      expect(started).toMatch(/Asked for a plan from .* \(Fake engine\)/);
      expect(started).toMatch(/Asked for a plan from .* \(Antigravity\)/);
      expect(
        repos.delegations.list().filter((d) => d.phase === 'plan' && d.issue?.id === ISSUE.id),
      ).toHaveLength(2);
      expect(inFlight()).toEqual([{ key: 'GRN-42', worked: false }]);
      expect(repos.workQueue.list().map((w) => w.args.task)).toEqual(['Tidy up']);
    });

    it('won’t queue a plan that couldn’t start once there’s space', async () => {
      repos.rooms.update(garden().id, { issueLimit: 1 });
      await lead.delegate({ direct: true, room: 'Garden', task: PROMPTS.hello, issue: OTHER });
      await settled();
      // 9 of the goal's 10 tasks are used: a plan round needs two, so it's refused, not queued.
      for (let i = 0; i < 8; i++) {
        const d = repos.delegations.create({
          leadAgentId: majordomo.id,
          workerAgentId: worker('claude').id,
          goalId: 'none',
          task: 't',
        });
        repos.delegations.finish(d.id, 'done', 'ok');
      }
      await expect(lead.plan({ room: 'Garden', task: 'Add a footer', issue: ISSUE })).rejects.toThrow(
        /This goal has had or queued 9 of its 10 tasks, and this needs 2/,
      );
      expect(repos.workQueue.list()).toEqual([]);
      const release = lead.tools().find((t) => t.name === 'release_issue')!;
      await expect(release.run({}, toolCall())).rejects.toThrow(/Give issueId, or delegationId/);
    });
  });
});
