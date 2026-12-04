import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { AntigravityEngine } from '../../src/core/engines/antigravity/engine';
import { EventHub } from '../../src/core/events/event-hub';
import { LeadService } from '../../src/core/lead/lead-service';
import { hoursByIssue } from '../../src/core/lead/time';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { Agent, Delegation, IssueRef, MessageBody } from '../../src/shared/models';
import { fakeAcpAgent } from '../fakes/fake-acp-agent';
import { FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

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

describe('hoursByIssue', () => {
  const d = (over: Partial<Delegation>): Delegation => ({
    id: Math.random().toString(36),
    leadAgentId: 'l',
    workerAgentId: 'w',
    task: 't',
    status: 'done',
    phase: 'work',
    planGroup: null,
    issue: ISSUE,
    resultText: null,
    createdAt: 0,
    startedAt: 0,
    finishedAt: 0,
    timeReported: false,
    reportedAt: 0,
    ...over,
  });
  const H = 3_600_000;

  it('counts overlapping work on one issue once, and different issues in full', () => {
    const other: IssueRef = { ...ISSUE, id: 'GRN-43', title: 'Footer' };
    const out = hoursByIssue([
      d({ startedAt: 0, finishedAt: H }),
      d({ startedAt: 0.5 * H, finishedAt: 1.5 * H }), // overlaps the first: same issue
      d({ issue: other, startedAt: 0, finishedAt: H }), // same hour, another issue
    ]);
    expect(out.map((t) => [t.issue.id, t.hours])).toEqual([
      ['GRN-42', 1.5],
      ['GRN-43', 1],
    ]);
  });

  it('leaves out time on the same issue that was already reported', () => {
    const before = d({ startedAt: 0, finishedAt: H, timeReported: true });
    const now = d({ startedAt: 0.5 * H, finishedAt: 2 * H });
    expect(hoursByIssue([now], [before])[0]?.hours).toBe(1);
    // Wholly inside reported time: nothing more to log.
    expect(hoursByIssue([d({ startedAt: 0.2 * H, finishedAt: 0.8 * H })], [before])[0]?.hours).toBe(0);
  });

  it('skips tasks without an issue, never started, or already reported; never logs under 0.01 h', () => {
    expect(
      hoursByIssue([
        d({ issue: null, startedAt: 0, finishedAt: 3 * H }),
        d({ startedAt: null, finishedAt: H }),
        d({ timeReported: true, startedAt: 0, finishedAt: H }),
      ]),
    ).toEqual([]);
    expect(hoursByIssue([d({ startedAt: 0, finishedAt: 1000 })])[0]?.hours).toBe(0.01);
  });
});

describe('plan first, then Claude works', () => {
  let dir: string;
  let repos: Repos;
  let agents: AgentManager;
  let lead: LeadService;
  let majordomo: Agent;
  let agyReady: boolean;
  let answer: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-plan-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    agyReady = true;
    answer = 'Go with Pip.';
    const rooms = new RoomRegistry(repos.rooms);
    rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub: new EventHub(),
      engines: {
        claude: new FakeEngine(),
        antigravity: new AntigravityEngine({ transport: fakeAcpAgent(), unsafeSettings: () => undefined }),
      },
      loginStatus: (engine) =>
        engine === 'antigravity' && !agyReady
          ? { ok: false, detail: 'Not signed in.' }
          : { ok: true, detail: 'ok' },
      leadDir: join(dir, 'majordomo'),
    });
    lead = new LeadService({ agents, repos, rooms, ask: async () => answer });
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
    expect(report?.text).toMatch(/## Fake engine: Pip/);
    expect(report?.text).toMatch(/## Antigravity: Moss/);
    expect(report?.text).toMatch(
      /Log this time to Harvest[\s\S]*GRN-42 "Build header" \(https:\/\/linear\.app\/.*\): \d+(\.\d+)? h/,
    );
    // Reported once: nothing left to log.
    expect(hoursByIssue(repos.delegations.list())).toEqual([]);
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

  it('a message from the person while the plan was still running doesn’t count as choosing it', async () => {
    await personSays('Also keep it small.');
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    const pip = worker('claude');
    await until(() => repos.delegations.list({ workerAgentId: pip.id })[0]?.status === 'done', 5000);
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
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
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
    repos.delegations.finish(theirs.id, 'done', 'Plan B');
    // Both in, but the comparison hasn't reached the majordomo yet.
    await expect(lead.delegate({ agent: pip.id, task: 'Build it' })).rejects.toThrow(
      /seen a plan and replied/,
    );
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
    // A newer plan that failed hides the older, finished one.
    const latest = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 'Plan again',
      phase: 'plan',
    });
    repos.delegations.finish(latest.id, 'failed', null);
    await expect(lead.delegate({ agent: pip.id, task: 'Build it', issue: ISSUE })).rejects.toThrow(
      /seen a plan and replied/,
    );
  });

  it('an ask_papa answer doesn’t count as choosing: it may be about something else', async () => {
    await lead.plan({ room: 'Garden', task: 'Add a footer' });
    await until(() => fromWorkers().length === 1);
    await until(() => repos.delegations.list().every((d) => d.reportedAt !== null));
    const pip = worker('claude');
    const askPapa = lead.tools().find((t) => t.name === 'ask_papa')!;
    await askPapa.run({ question: 'Which Harvest project?' });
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
    lead.reportOwedTime();
    await until(() =>
      fromWorkers().some((b) => /The plans are in for: Plan the footer[\s\S]*sticky footer/.test(b.text)),
    );
    await until(() => repos.delegations.get(plan.id)?.reportedAt !== null);
    await new Promise((r) => setTimeout(r, 5));
    await personSays('Go with it.');
    await expect(lead.delegate({ agent: pip.id, task: PROMPTS.hello })).resolves.toMatch(/Delegated to Pip/);
  });

  it('reports a plan group once, even when a cancel and the other plan end together', async () => {
    await lead.plan({ room: 'Garden', task: PROMPTS.long });
    const moss = worker('antigravity');
    const mossTask = repos.delegations.list({ workerAgentId: moss.id })[0]!;
    await lead.cancel(mossTask.id);
    await until(() => fromWorkers().length >= 1, 8000);
    await new Promise((r) => setTimeout(r, 100));
    expect(fromWorkers().filter((b) => /The plans are in/.test(b.text))).toHaveLength(1);
  });

  it('logs time owed from tasks the app was closed during', async () => {
    const out = await lead.delegate({ room: 'Garden', task: PROMPTS.long, issue: ISSUE, direct: true });
    const id = /Delegation id: (\S+)/.exec(out)?.[1] as string;
    await until(() => repos.delegations.get(id)?.startedAt !== null);
    await new Promise((r) => setTimeout(r, 20));
    // What a normal quit does, then the next start.
    repos.delegations.finishAllRunning('cancelled', 'The app was closed.');
    lead.reportOwedTime();
    await until(() => fromWorkers().some((b) => /The app was closed while agents worked/.test(b.text)));
    expect(fromWorkers().at(-1)?.text).toMatch(/GRN-42 "Build header" .*: [\d.]+ h on \d{4}-\d{2}-\d{2}/);
    lead.reportOwedTime(); // Nothing left: no second message.
    await new Promise((r) => setTimeout(r, 30));
    expect(fromWorkers().filter((b) => /The app was closed while/.test(b.text))).toHaveLength(1);
  });

  it('after a crash, time with no known end isn’t logged', () => {
    const d0 = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: majordomo.id,
      goalId: 'g',
      task: 't',
      issue: ISSUE,
    });
    repos.delegations.markStarted(d0.id, Date.now() - 3_600_000);
    repos.delegations.finishAllRunning('cancelled', 'Crashed.', { endKnown: false });
    // No made-up span either: it mustn't hide real time on the same issue.
    expect(repos.delegations.get(d0.id)).toMatchObject({
      timeReported: true,
      startedAt: null,
      status: 'cancelled',
    });
  });

  it('times a task from when it started, and still reports the time of one the majordomo cancels', async () => {
    const out = await lead.delegate({ room: 'Garden', task: PROMPTS.long, issue: ISSUE, direct: true });
    const id = /Delegation id: (\S+)/.exec(out)?.[1] as string;
    await until(() => repos.delegations.get(id)?.startedAt !== null);
    await new Promise((r) => setTimeout(r, 20)); // A task that lasted no time logs nothing.
    await lead.cancel(id);
    await until(() => fromWorkers().some((b) => /Log this time to Harvest/.test(b.text)));
    expect(repos.delegations.get(id)).toMatchObject({ status: 'cancelled', timeReported: true });
  });
});
