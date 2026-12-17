// The limit on issues in flight per room, as the app wires it: what counts,
// the queue, the message telling the majordomo a slot is free, and restarts.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SENDER } from '../../src/core/agents/agent-manager';
import { createApp, type App } from '../../src/main/app';
import type { Agent, IssueRef } from '../../src/shared/models';
import { FAKE_PROMPTS, FAKE_SERVER, FakeEngine } from '../fakes/fake-engine';
import { noProcesses } from '../fakes/fake-processes';
import { PROMPTS } from '../fakes/scripts';
import { toolCall } from '../fakes/tool-call';
import { AGENT_NAMES } from '../../src/core/agents/names';
import { fakeNameModel } from '../fakes/fake-names';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const issue = (n: number): IssueRef => ({
  id: `QQ-${n}`,
  title: `Issue ${n}`,
  url: `https://linear.app/x/issue/QQ-${n}`,
});
const delegationId = (out: string) => /Delegation id: (\S+)/.exec(out)?.[1] as string;
const queuedId = (out: string) => /Queued id: (\S+)/.exec(out)?.[1] as string;

describe('issues in flight per room', () => {
  let dir: string;
  let app: App;
  let engine: FakeEngine;
  let garden: string;
  let shed: string;
  let pip: Agent;
  let moss: Agent;
  let nameModel: ReturnType<typeof fakeNameModel>;

  const start = async () => {
    engine = new FakeEngine();
    app = createApp({
      dataDir: join(dir, 'data'),
      engines: { claude: engine },
      processes: noProcesses,
      askModel: nameModel.ask,
    });
    await app.refreshLogins();
  };

  beforeEach(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-room-limits-')));
    mkdirSync(join(dir, 'garden'));
    mkdirSync(join(dir, 'shed'));
    nameModel = fakeNameModel();
    await start();
    garden = app.rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' }).id;
    shed = app.rooms.createWorkspaceRoom({ path: join(dir, 'shed'), name: 'Shed' }).id;
    pip = await app.agents.create({ roomId: garden, name: 'Pip' });
    moss = await app.agents.create({ roomId: garden, name: 'Moss' });
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const inFlight = (roomId?: string) =>
    app.repos.delegations.issuesInFlight(roomId).map((f) => f.issue?.id ?? `plan: ${f.task}`);
  const load = (roomId: string) => app.lead.roomLoad().find((l) => l.roomId === roomId)!;
  const work = (agent: Agent, n: number, task: string = PROMPTS.hello) =>
    app.lead.delegate({ direct: true, agent: agent.id, task, issue: issue(n) });
  const finished = (out: string) => until(() => app.lead.check(delegationId(out)).status !== 'running');
  /** The app's messages to the majordomo that a slot is free, as delivered. */
  const delivered = () =>
    app.repos.messages
      .list(app.agents.lead()!.id)
      .flatMap((m) =>
        m.body.type === 'user' && m.body.text.startsWith('A slot is free') ? [m.body.text] : [],
      );
  /** The same, with any still waiting in its queue (it's mid-reply): a duplicate would show here. */
  const slots = () => [
    ...delivered(),
    ...app.agents
      .queued(app.agents.lead()!.id)
      .flatMap((q) => (q.text.startsWith('A slot is free') ? [q.text] : [])),
  ];
  /** The majordomo has nothing under way or waiting: what it was sent is delivered. */
  const settled = () =>
    until(() => {
      const lead = app.agents.lead()!.id;
      return !app.agents.isBusy(lead) && app.agents.queued(lead).length === 0;
    });
  const slotText = (q: string, n: number, extra = '') =>
    `A slot is free in Garden: QQ-${n} "Issue ${n}" is next in its queue${extra} (queued id ${q})`;
  const startedFor = (n: number) => app.repos.delegations.list().filter((d) => d.issue?.id === `QQ-${n}`);
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    app.lead
      .tools()
      .find((t) => t.name === name)!
      .run(args, toolCall());
  const toMajordomo = () =>
    app.repos.messages
      .list(app.agents.lead()!.id)
      .flatMap((m) => (m.body.type === 'user' || m.body.type === 'note' ? [m.body.text] : []));

  it('hands a task out with its issue as Linear has it', async () => {
    const brief = vi.spyOn(app.linear, 'issueBrief').mockResolvedValue('QQ-1: Issue 1\n\nPaint the gate.');
    await finished(await work(pip, 1));
    expect(brief).toHaveBeenCalledWith('QQ-1');
    const handOut = app.repos.messages
      .list(pip.id)
      .flatMap((m) => (m.body.type === 'user' && m.body.from ? [m.body.text] : []));
    expect(handOut).toEqual([
      expect.stringContaining('The issue in Linear as it is now:\n\nQQ-1: Issue 1\n\nPaint the gate.'),
    ]);
  });

  it('counts an issue from its hand-out until it’s done, and again through rework', async () => {
    expect(inFlight()).toEqual([]);
    await finished(await work(pip, 1));
    // Its task is finished, but the issue isn't done: still in flight.
    expect(inFlight(garden)).toEqual(['QQ-1']);
    expect(inFlight(shed)).toEqual([]);
    await app.time.done('QQ-1', 'majordomo');
    expect(inFlight()).toEqual([]);

    await finished(await work(pip, 1));
    expect(inFlight(garden)).toEqual(['QQ-1']);
    await app.time.done('QQ-1', 'majordomo');
    expect(inFlight()).toEqual([]);
  });

  it('counts plans, but not work without an issue or a hand-off that failed', async () => {
    const lead = app.agents.lead()!;
    await finished(await app.lead.delegate({ direct: true, agent: pip.id, task: PROMPTS.hello }));
    await finished(
      await app.lead.delegate({ phase: 'plan', agent: moss.id, task: PROMPTS.hello, issue: issue(2) }),
    );
    const failed = app.repos.delegations.create({
      leadAgentId: lead.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 't',
      issue: issue(3),
    });
    app.repos.delegations.finish(failed.id, 'failed', 'It never got going.');
    expect(inFlight()).toEqual(['QQ-2']);
  });

  it('marks an issue with no time done, so it leaves its room', async () => {
    const lead = app.agents.lead()!;
    app.repos.issueTime.upsertIssue(issue(4));
    app.repos.delegations.create({
      leadAgentId: lead.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 't',
      issue: issue(4),
    });
    expect(app.repos.issueTime.open('QQ-4')).toMatchObject({
      spans: [],
      exactSpans: [],
      uatSpans: [],
      awaySpans: [],
      adjustMs: 0,
    });
    expect(inFlight()).toEqual(['QQ-4']);
    expect(await app.time.done('QQ-4', 'majordomo')).toMatch(/No time was kept/);
    expect(inFlight()).toEqual([]);
    expect(app.repos.issueTime.lastCompletedAt('QQ-4')).not.toBeNull();
    // Done again with nothing since: no second entry.
    expect(await app.time.done('QQ-4', 'majordomo')).toMatch(/nothing to log/);
    expect(app.repos.issueTime.entries().filter((e) => e.issueId === 'QQ-4')).toHaveLength(1);
  });

  it('stops counting a released issue until it’s handed out again', async () => {
    await finished(await work(pip, 5));
    // The majordomo, when the person says it was abandoned.
    expect(await tool('release_issue', { issueId: 'QQ-5' })).toBe(
      "QQ-5 no longer counts toward Garden's limit. It counts again if it's handed out again.",
    );
    expect(inFlight()).toEqual([]);
    await expect(tool('release_issue', { issueId: 'QQ-5' })).rejects.toThrow(/isn't in flight/);
    await finished(await work(pip, 5));
    expect(inFlight()).toEqual(['QQ-5']);
  });

  it('takes an issue id in any case, or with stray spaces, as that issue', async () => {
    await finished(await work(pip, 4));
    expect(await tool('release_issue', { issueId: 'qq-4' })).toBe(
      "QQ-4 no longer counts toward Garden's limit. It counts again if it's handed out again.",
    );
    expect(inFlight()).toEqual([]);
    await finished(await work(pip, 4));
    // Handed out again as " qq-4": the same issue, counted once.
    await finished(
      await tool('delegate', {
        agent: pip.id,
        task: PROMPTS.hello,
        direct: true,
        issue: { ...issue(4), id: ' qq-4' },
      }),
    );
    expect(inFlight()).toEqual(['QQ-4']);
  });

  it('queues new work for a full room, lets follow-ups through, and never starts it on its own', async () => {
    app.settings.set('rooms.issueLimit', 1);
    const first = await work(pip, 1);
    await finished(first);
    const out = await work(moss, 2);
    expect(out).toMatch(/Garden is full: 1 of 1 issues are in flight there \(QQ-1\), so this is queued/);
    // Queued work hasn't started.
    expect(out).not.toMatch(/starts now/);
    expect(app.repos.workQueue.list(garden)).toMatchObject([
      { position: 1, args: { agent: moss.id, issue: issue(2), engine: 'claude', direct: true } },
    ]);
    expect(app.repos.delegations.list().filter((d) => d.issue?.id === 'QQ-2')).toEqual([]);
    expect(toMajordomo()).toContainEqual(expect.stringMatching(/^Queued in Garden \(#1\) for Moss/));
    // The same issue again is refused, not queued twice.
    await expect(work(pip, 2)).rejects.toThrow(/QQ-2 is already queued in Garden/);
    // More work or a plan on an issue in flight there, and work without an issue, aren't held back.
    await finished(await work(pip, 1));
    await finished(await app.lead.delegate({ direct: true, agent: pip.id, task: PROMPTS.hello }));
    // Nor is a question, which never counts.
    await finished(await app.lead.delegate({ phase: 'ask', agent: pip.id, task: PROMPTS.hello }));
    await finished(
      await app.lead.delegate({ phase: 'plan', agent: pip.id, task: PROMPTS.hello, issue: issue(1) }),
    );
    // A plan on another issue counts, so it's held back like work.
    expect(
      await app.lead.delegate({ phase: 'plan', agent: pip.id, task: PROMPTS.hello, issue: issue(9) }),
    ).toMatch(/Garden is full: .*\(#2 in its queue\)/);
    expect(app.repos.workQueue.list(garden)[1]?.args).toMatchObject({ agent: pip.id, phase: 'plan' });
    expect(inFlight(garden)).toEqual(['QQ-1']);
    // Another room has its own space.
    await finished(
      await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.hello, issue: issue(3) }),
    );
    expect(inFlight(shed)).toEqual(['QQ-3']);
    // A room with work already waiting queues new work behind it.
    app.settings.set('rooms.issueLimit', 2);
    expect(await work(pip, 4)).toMatch(/queued behind it \(#3\)/);

    // Space, but nothing starts by itself.
    await app.time.done('QQ-1', 'majordomo');
    await new Promise((r) => setTimeout(r, 50));
    expect(app.repos.delegations.list().filter((d) => d.issue?.id === 'QQ-2')).toEqual([]);
    expect(app.repos.workQueue.list(garden)).toHaveLength(3);
  });

  it('tells the majordomo once when queued work could start, and never starts it', async () => {
    app.settings.set('rooms.issueLimit', 1);
    app.settings.set('engines.claude.concurrency', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    const c = queuedId(await work(moss, 3));
    expect(slots()).toEqual([]);

    // Space in the room: one message, for it to ask the person.
    await app.time.done('QQ-1', 'majordomo');
    await until(() => slots().length === 1);
    const start = 'Start QQ-2 "Issue 2" in Garden?';
    // Raised as the message reaches the majordomo.
    const asked = () => app.threads.openAsks().find((a) => a.kind === 'question' && a.question === start);
    await until(() => !!asked());
    expect(slots()[0]).toBe(
      `${slotText(q, 2)}, and 1 more is queued. The app asks the person "${start}" in "Issue 2" (thread ${asked()!.threadId}): put it to them with tell_papa in that thread (forAsk: the app's ask there, in list_threads), and call start_queued only if they say yes.`,
    );

    // Its engine fills up and frees, the limit is saved again: no second message.
    for (let i = 0; i < 2; i++) {
      // A new agent each time: the one before may not have stopped yet.
      const busy = await app.lead.delegate({
        direct: true,
        room: shed,
        task: PROMPTS.long,
        name: `Busy ${i}`,
      });
      await app.lead.cancel(delegationId(busy));
    }
    app.settings.set('rooms.issueLimit', 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(slots()).toHaveLength(1);
    expect(startedFor(2)).toEqual([]);

    // The room fills up (the person starts the other one) and frees: told again.
    await finished(await app.lead.startQueued(c, { by: 'person' }));
    await app.time.done('QQ-3', 'majordomo');
    await until(() => slots().length === 2);
    expect(slots()[1]).toMatch(new RegExp(`^${slotText(q, 2).replace(/[()]/g, '\\$&')}\\. The app asks`));
    // Still nothing started on its own.
    await new Promise((r) => setTimeout(r, 100));
    expect(startedFor(2)).toEqual([]);
  });

  it('tells the majordomo about the new next work when queued work is moved or dropped', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const a = queuedId(await work(moss, 2));
    const b = queuedId(await work(moss, 3));
    await app.time.done('QQ-1', 'majordomo');
    await until(() => slots().length === 1);
    await settled();
    await tool('move_queued', { queuedId: b, direction: 'up' });
    await until(() => slots().length === 2);
    expect(slots()[1]).toContain(`(queued id ${b})`);
    await settled();
    // Already at the end: its queue didn't change, so nothing new.
    await tool('move_queued', { queuedId: a, direction: 'down' });
    await tool('drop_queued', { queuedId: b });
    await until(() => slots().length === 3);
    expect(slots()[2]).toContain(`(queued id ${a}). The app asks`);
    await new Promise((r) => setTimeout(r, 100));
    expect(slots()).toHaveLength(3);
    expect([...startedFor(2), ...startedFor(3)]).toEqual([]);
  });

  it('asks in the room’s name, which then waits on the person until the queued work is dropped or started or the room fills', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const a = queuedId(await work(moss, 2));
    const b = queuedId(await work(moss, 3));
    await app.time.done('QQ-1', 'majordomo');
    await until(() => slots().length === 1);
    await settled();
    const asked = app.repos.messages
      .list(app.agents.lead()!.id)
      .find((m) => m.body.type === 'user' && m.body.text.startsWith('A slot is free'))!;
    expect(asked.body).toMatchObject({ from: APP_SENDER, fromRoomIds: [garden] });
    const queuedAsks = () =>
      app.threads
        .openAsks({ waitsOn: 'papa' })
        .flatMap((a) => (a.kind === 'question' && a.settle?.queuedId ? [a] : []));
    const waiting = () => queuedAsks().map((a) => [a.settle?.room.name, a.settle?.queuedId]);
    await until(() => waiting().length === 1);
    expect(queuedAsks()[0]).toMatchObject({
      question: 'Start QQ-2 "Issue 2" in Garden?',
      settle: { room: { id: garden, name: 'Garden' }, issue: { id: 'QQ-2' } },
      // Raised by the app: none of the majordomo's messages has asked it of the person yet.
      agentId: APP_SENDER,
    });
    expect(waiting()).toEqual([['Garden', a]]);

    // Dropped: the ask about the next one takes its place.
    await tool('drop_queued', { queuedId: a });
    expect(waiting()).toEqual([]);
    await until(() => waiting().length === 1);
    expect(waiting()).toEqual([['Garden', b]]);

    // The room fills (the person starts other queued work): no longer the ask, at once.
    await settled();
    const other = queuedId(await work(pip, 4));
    await finished(await app.lead.startQueued(other, { by: 'person' }));
    expect(waiting()).toEqual([]);
    await app.time.done('QQ-4', 'majordomo');
    await until(() => waiting().length === 1);
    expect(waiting()).toEqual([['Garden', b]]);

    // Started: nothing is left to decide.
    await settled();
    await finished(await app.lead.startQueued(b, { by: 'person' }));
    await until(() => waiting().length === 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(waiting()).toEqual([]);
  });

  it('starts queued work as handed out, re-checking first, and tells the majordomo', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    await expect(app.lead.startQueued(q, { by: 'person' })).rejects.toThrow(
      /Garden is full: 1 of 1 issues are in flight there \(QQ-1\)\. Wait for one to be done. To go over the limit, the person can ask the Majordomo to start it anyway/,
    );
    await app.time.done('QQ-1', 'majordomo');
    await until(() => slots().length === 1);

    const out = await app.lead.startQueued(q, { by: 'person' });
    expect(out).toMatch(/^Delegated to Moss/);
    expect(out).toContain(
      "QQ-2 starts now: if it hasn't started in Linear (unstarted or backlog), set it to its team's started status.",
    );
    await finished(out);
    expect(app.repos.workQueue.list()).toEqual([]);
    expect(inFlight(garden)).toEqual(['QQ-2']);
    await until(() =>
      toMajordomo().some((t) => t.startsWith('The person started queued work on QQ-2 in Garden.')),
    );
    await expect(app.lead.startQueued(q, { by: 'person' })).rejects.toThrow(/gone/);
  });

  it('counts a name queued work will give as taken, except by that work', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(
      await app.lead.delegate({
        direct: true,
        room: garden,
        name: 'Quillwort',
        task: PROMPTS.hello,
        issue: issue(2),
      }),
    );
    // A taken name is refused, not queued.
    await expect(
      app.lead.delegate({ direct: true, room: garden, name: 'pip', task: PROMPTS.hello, issue: issue(3) }),
    ).rejects.toThrow(/never reused/);
    await expect(
      app.lead.delegate({
        direct: true,
        room: garden,
        name: 'quillwort',
        task: PROMPTS.hello,
        issue: issue(3),
      }),
    ).rejects.toThrow(/Queued work will make an agent called "quillwort"/);
    await expect(app.agents.create({ roomId: shed, name: 'Quillwort' })).rejects.toThrow(
      /Queued work will make/,
    );
    await app.time.done('QQ-1', 'majordomo');
    const out = await app.lead.startQueued(q, { by: 'person' });
    expect(out).toMatch(/^Delegated to Quillwort/);
    await finished(out);
  });

  describe('once the app’s own names ran out while work waited', () => {
    const standby = () => app.repos.namePool.list('plants');
    /** Queues work for a new agent in Garden, then uses up the app's names and the crew, and frees the slot. */
    const queueThenRunOut = async () => {
      app.settings.set('rooms.issueLimit', 1);
      await finished(await work(pip, 1));
      const q = queuedId(
        await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(2) }),
      );
      for (const name of AGENT_NAMES.slice(2)) {
        app.repos.agents.archive(app.repos.agents.create({ roomId: shed, name, engine: 'claude' }).id);
      }
      // No crew left: it has to make an agent.
      await app.agents.archive(pip.id);
      await app.agents.archive(moss.id);
      // Filled at startup.
      await until(() => standby().length === 100);
      return q;
    };

    it('the person’s Start names the new agent from standby', async () => {
      const q = await queueThenRunOut();
      const next = standby()[0]!;
      const asked = nameModel.asks.length;
      await app.time.done('QQ-1', 'majordomo');
      const out = await app.lead.startQueued(q, { by: 'person' });
      expect(out).toMatch(new RegExp(`^Delegated to ${next}`));
      expect(standby()).not.toContain(next);
      // Topped up again.
      await until(() => standby().length === 100);
      expect(nameModel.asks.length).toBeGreaterThan(asked);
      await finished(out);
    });

    it('the majordomo’s start_queued names it too, noting its id', async () => {
      const q = await queueThenRunOut();
      await app.time.done('QQ-1', 'majordomo');
      const call = toolCall();
      const out = await app.lead
        .tools()
        .find((t) => t.name === 'start_queued')!
        .run({ queuedId: q }, call);
      const name = /^Delegated to (\w+)/.exec(out)?.[1];
      const made = app.agents.list().find((a) => a.name === name)!;
      expect(made.name).toMatch(/^Made/);
      expect(call.ids).toEqual({ roomIds: [garden], agentIds: [made.id] });
      await finished(out);
    });

    it('starting by itself makes up a name when none are on standby', async () => {
      app.settings.set('rooms.autoStartQueued', true);
      await queueThenRunOut();
      const had = standby();
      app.repos.namePool.remove('plants', had);
      await app.time.done('QQ-1', 'majordomo');
      await until(() => startedFor(2).length === 1);
      const agent = app.agents.get(startedFor(2)[0]!.workerAgentId)!;
      expect(agent.name).toMatch(/^Made/);
      expect(had).not.toContain(agent.name);
    });

    it('starting by itself says why it couldn’t when no name can be made, and the majordomo is asked instead', async () => {
      app.settings.set('rooms.autoStartQueued', true);
      await queueThenRunOut();
      app.repos.namePool.remove('plants', standby());
      nameModel.fail = new Error('fetch failed');
      await app.time.done('QQ-1', 'majordomo');
      await until(() =>
        toMajordomo().some(
          (t) =>
            t.includes("It couldn't start by itself: No name is free for a new agent") &&
            t.includes('(fetch failed)'),
        ),
      );
      expect(startedFor(2)).toEqual([]);
    });
  });

  it('starts anyway over a full room only when asked to, and never over an engine’s cap', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    app.settings.set('engines.claude.concurrency', 1);
    const busy = await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.long });
    await expect(app.lead.startQueued(q, { by: 'person', anyway: true })).rejects.toThrow(
      /1 Fake engine task is already out/,
    );
    // Both full: the engine's cap answers first, as before rooms had limits.
    await expect(work(pip, 3)).rejects.toThrow(/1 Fake engine task is already out/);
    await app.lead.cancel(delegationId(busy));

    await finished(await app.lead.startQueued(q, { by: 'person', anyway: true }));
    expect(inFlight(garden)).toEqual(['QQ-1', 'QQ-2']);
    expect(load(garden)).toMatchObject({ limit: 1, queue: [] });
  });

  it('stops nothing when a limit is lowered, and takes each room’s own', async () => {
    await finished(await work(pip, 1));
    await finished(await work(moss, 2));
    app.settings.set('rooms.issueLimit', 1);
    expect(load(garden).inFlight).toHaveLength(2);
    expect(load(garden).limit).toBe(1);
    expect(await work(pip, 3)).toMatch(/2 of 1 issues are in flight/);

    // No limit for the room: the queued work can start (when the person says).
    app.rooms.update(garden, { issueLimit: 0 });
    app.hub.publish({ type: 'rooms-changed', rooms: app.rooms.list() });
    expect(load(garden).limit).toBeNull();
    await until(() => slots().length === 1);
    expect(startedFor(3)).toEqual([]);
    app.rooms.update(garden, { issueLimit: 5 });
    expect(load(garden).limit).toBe(5);
    expect(() => app.rooms.update(garden, { issueLimit: 21 })).toThrow(/At most 20/);
    app.rooms.update(garden, { issueLimit: null });
    expect(load(garden).limit).toBe(1);
  });

  it('keeps the queue across a restart, and asks to start it then', async () => {
    app.settings.set('rooms.issueLimit', 1);
    // Still running when the app closes: it stays in flight.
    await work(pip, 1, PROMPTS.long);
    const q = queuedId(await work(moss, 2));
    await app.close();

    await start();
    expect(inFlight(garden)).toEqual(['QQ-1']);
    expect(app.repos.workQueue.list(garden)).toMatchObject([{ id: q, args: { issue: issue(2) } }]);
    expect(slots()).toEqual([]);
    await app.time.done('QQ-1', 'majordomo');
    await until(() => slots().length === 1);
    await finished(await app.lead.startQueued(q, { by: 'person' }));
    expect(inFlight(garden)).toEqual(['QQ-2']);
  });

  it('tells the majordomo again after a restart while there’s still space', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    await app.time.done('QQ-1', 'majordomo');
    await until(() => delivered().length === 1);
    await app.close();
    await start();
    await until(() => delivered().length === 2);
    expect(delivered()[1]).toContain(`(queued id ${q})`);
    expect(startedFor(2)).toEqual([]);
  });

  it('reorders and drops queued work, and lists it for the majordomo', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const a = queuedId(await work(moss, 2));
    const b = queuedId(await work(moss, 3));
    expect(await tool('move_queued', { queuedId: b, direction: 'up' })).toBe(
      "QQ-3 is now #1 in its room's queue.",
    );
    expect(app.repos.workQueue.list(garden).map((q) => q.id)).toEqual([b, a]);
    const run = tool;
    expect(JSON.parse(await run('list_rooms'))).toContainEqual(
      expect.objectContaining({ name: 'Garden', inFlight: ['QQ-1'], limit: 1, queued: 2 }),
    );
    expect(JSON.parse(await run('list_queue'))).toMatchObject([
      {
        room: 'Garden',
        limit: 1,
        inFlight: ['QQ-1'],
        queue: [
          { queuedId: b, position: 1, issue: 'QQ-3' },
          { queuedId: a, position: 2 },
        ],
      },
    ]);
    expect(await run('drop_queued', { queuedId: b })).toBe('Dropped the queued work on QQ-3 in Garden.');
    expect(app.repos.workQueue.list(garden)).toMatchObject([{ id: a, position: 1 }]);
    await expect(run('start_queued', { queuedId: a })).rejects.toThrow(/Garden is full/);
    // Started anyway, when the person asks for that in chat.
    expect(await run('start_queued', { queuedId: a, force: true })).toMatch(/^Delegated to Moss/);
    expect(inFlight(garden)).toEqual(['QQ-1', 'QQ-2']);
  });

  it('passes over queued work that can’t start, saying why, so it doesn’t hold the room', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const stuck = queuedId(await work(moss, 2));
    const next = queuedId(
      await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(3) }),
    );
    await app.agents.archive(moss.id);
    const listed = async () =>
      (
        JSON.parse(String(await tool('list_queue'))) as Array<{
          queue: Array<{ queuedId: string; blocked?: string }>;
        }>
      )[0]!.queue;
    expect((await listed()).find((q) => q.queuedId === stuck)?.blocked).toMatch(
      /agent it was for was archived/,
    );
    await app.time.done('QQ-1', 'majordomo');
    // Told about the work that can start, not the head that can't.
    await until(() => slots().length === 1);
    expect(slots()[0]).toContain(`${slotText(next, 3, ' that can start')}, and 1 more is queued.`);
    expect((await listed()).find((q) => q.queuedId === next)?.blocked).toBeUndefined();
    await expect(app.lead.startQueued(stuck, { by: 'person' })).rejects.toThrow(/archived/);
    await finished(await app.lead.startQueued(next, { by: 'person' }));
    // Only the stuck one is left, and it doesn't make new work wait behind it.
    app.settings.set('rooms.issueLimit', 2);
    await finished(await work(pip, 4));
    expect(inFlight(garden)).toEqual(['QQ-3', 'QQ-4']);
  });

  it('tells the majordomo about queued work for a new agent after a restart, once its engine is signed in', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(
      await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(2) }),
    );
    await app.time.done('QQ-1', 'majordomo');
    await until(() => delivered().length === 1);
    await app.close();
    // start() waits for the sign-in check, as the app does in the background.
    await start();
    await until(() => delivered().length === 2);
    expect(delivered()[1]).toContain(`(queued id ${q})`);
  });

  it('won’t ask an agent with queued work to plan something else', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    await work(moss, 2);
    await expect(
      app.lead.delegate({ phase: 'plan', agent: moss.id, task: PROMPTS.hello, issue: issue(7) }),
    ).rejects.toThrow(/Moss has queued work on QQ-2/);
    // A plan on the queued issue would start it counting, so it's refused like more work on it.
    await expect(
      app.lead.delegate({ phase: 'plan', agent: moss.id, task: PROMPTS.hello, issue: issue(2) }),
    ).rejects.toThrow(/QQ-2 is already queued in Garden/);
  });

  it('doesn’t tell the majordomo again as an agent with queued work gets busy and free', async () => {
    app.settings.set('rooms.issueLimit', 2);
    await finished(await work(pip, 1));
    await finished(await work(pip, 9));
    const a = queuedId(await work(moss, 2));
    const b = queuedId(
      await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(3) }),
    );
    await app.time.done('QQ-9', 'majordomo');
    await until(() => slots().length === 1);
    expect(slots()[0]).toContain(`(queued id ${a})`);
    for (let i = 0; i < 2; i++) {
      // Moss gets busy (the person writes to it): what's next that can start is the other one.
      await app.agents.send(moss.id, PROMPTS.long);
      app.settings.set('rooms.issueLimit', 2);
      await app.agents.interrupt(moss.id);
      await until(() => !app.agents.isBusy(moss.id));
      app.settings.set('rooms.issueLimit', 2);
    }
    await new Promise((r) => setTimeout(r, 100));
    // Each was told about once, however often Moss got busy.
    expect(slots()).toHaveLength(2);
    expect(slots()[1]).toContain(`(queued id ${b})`);
    expect([...startedFor(2), ...startedFor(3)]).toEqual([]);
  });

  describe("a room's crew", () => {
    const toRoom = (n?: number, task: string = PROMPTS.hello, name?: string) =>
      app.lead.delegate({
        direct: true,
        room: garden,
        task,
        ...(n ? { issue: issue(n) } : {}),
        ...(name ? { name } : {}),
      });
    const workerOf = (out: string) => app.lead.check(delegationId(out)).agent;
    const workers = () => app.agents.list().filter((a) => a.role !== 'lead');

    it('hands work to a free crew agent, by issue, then what it holds, then the least used', async () => {
      // Pip first: neither holds anything, and it's older.
      const one = await toRoom(1);
      await finished(one);
      expect(workerOf(one)).toBe('Pip');
      // Pip holds QQ-1 in flight: Moss.
      const two = await toRoom(2);
      await finished(two);
      expect(workerOf(two)).toBe('Moss');
      // More on QQ-1: Pip, which worked on it.
      const again = await toRoom(1);
      await finished(again);
      expect(workerOf(again)).toBe('Pip');
      expect(workers()).toHaveLength(2);
    });

    it('passes over a workspace agent with uncommitted changes in a worktree it would switch to the issue’s branch', async () => {
      const repo = join(dir, 'garden', 'app');
      mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
      writeFileSync(join(repo, 'wip.txt'), 'x');
      app.rooms.update(garden, { repos: [repo] });
      // Pip's worktree of the repo, as its last session left it (the repo itself stands in for it).
      app.repos.agents.addRepoWorktrees(pip.id, [{ repo, path: repo }]);
      // Pip, the older, would be first: it's passed over, as it would have to switch.
      const onBranch = await app.lead.delegate({
        direct: true,
        room: garden,
        task: PROMPTS.hello,
        issue: { ...issue(1), branch: 'qq-1-x' },
      });
      await finished(onBranch);
      expect(workerOf(onBranch)).toBe('Moss');
      // Once the repo is detached, the worktree stays only for its changes and isn't switched: no bar.
      app.rooms.update(garden, { repos: [] });
      const detached = await app.lead.delegate({
        direct: true,
        room: garden,
        task: PROMPTS.hello,
        issue: { ...issue(2), branch: 'qq-2-x' },
      });
      await finished(detached);
      expect(workerOf(detached)).toBe('Pip');
    });

    it('makes an agent only while the crew is short, and refuses when none is free unless named', async () => {
      await app.agents.archive(moss.id);
      // Pip is busy and the crew of 2 is short: a new agent.
      const busy = await toRoom(undefined, PROMPTS.long);
      const made = await toRoom(undefined, PROMPTS.long);
      expect(workerOf(busy)).toBe('Pip');
      expect(workers()).toHaveLength(2);
      expect(workerOf(made)).not.toBe('Pip');
      await expect(toRoom()).rejects.toThrow(
        /Garden keeps 2 .* agents \(its crew\), and none is free for this: Pip is working; .* is working\. .*pass name/,
      );
      expect(workerOf(await toRoom(undefined, PROMPTS.hello, 'Quillwort'))).toBe('Quillwort');
      await app.lead.cancel(delegationId(busy));
      await app.lead.cancel(delegationId(made));
    });

    it('starts queued work by itself with the setting on, and tells the majordomo', async () => {
      app.settings.set('rooms.issueLimit', 1);
      app.settings.set('rooms.autoStartQueued', true);
      await finished(await work(pip, 1));
      const q = queuedId(await toRoom(2));
      expect(JSON.parse(await tool('list_queue'))[0].queue).toMatchObject([
        { queuedId: q, agent: '(a crew agent)' },
      ]);
      await app.time.done('QQ-1', 'majordomo');
      await until(() => startedFor(2).length === 1);
      await until(() =>
        toMajordomo().some((t) =>
          t.startsWith('A slot was free in Garden, so the app started queued work on QQ-2 by itself'),
        ),
      );
      expect(slots()).toEqual([]);
    });

    it('offers to archive the agents beyond the crew once the limit drops', async () => {
      app.settings.set('rooms.issueLimit', 1);
      const crew = () =>
        app.threads
          .openAsks({ threadId: app.threads.crew(garden).id })
          .flatMap((a) => (a.kind === 'crew' ? [a] : []));
      await until(() => crew().length === 1);
      expect(crew()[0]).toMatchObject({ waitsOn: 'papa', agentIds: [pip.id] });
      // Pip gets new work (off the card) on an issue it holds in flight: Moss is the one spare now.
      await finished(await work(pip, 1));
      await until(() => crew()[0]?.agentIds.join() === moss.id);
      expect(crew()).toHaveLength(1);
    });

    it('offers an agent once its task closes, not at its turn end while the task is still open', async () => {
      const crew = () =>
        app.threads
          .openAsks({ threadId: app.threads.crew(garden).id })
          .flatMap((a) => (a.kind === 'crew' ? [a] : []));
      app.settings.set('rooms.issueLimit', 1);
      await until(() => crew().length === 1);
      // New work closes the card; Pip stays busy, so Moss is the one to spare once its task closes.
      const pips = await work(pip, 1, PROMPTS.long);
      await finished(await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.hello }));
      await until(() => crew()[0]?.agentIds.join() === moss.id);
      await app.lead.cancel(delegationId(pips));
    });

    it('makes no more agents than the crew is short, even when asked at once', async () => {
      await app.agents.archive(moss.id);
      const busy = await toRoom(undefined, PROMPTS.long);
      const both = await Promise.allSettled([
        toRoom(undefined, PROMPTS.long),
        toRoom(undefined, PROMPTS.long),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(workers()).toHaveLength(2);
      await app.lead.cancel(delegationId(busy));
      for (const r of both) if (r.status === 'fulfilled') await app.lead.cancel(delegationId(r.value));
    });

    it('starts work already announced once the setting is turned on', async () => {
      app.settings.set('rooms.issueLimit', 1);
      await finished(await work(pip, 1));
      await toRoom(2);
      await app.time.done('QQ-1', 'majordomo');
      await until(() => slots().length === 1);
      expect(startedFor(2)).toEqual([]);
      app.settings.set('rooms.autoStartQueued', true);
      await until(() => startedFor(2).length === 1);
    });
  });

  describe('urgent work', () => {
    /** Linear's priority per issue: QQ-9 is Urgent; `null` for one Linear can't say about. */
    let priorities: Record<string, number | null>;
    beforeEach(() => {
      priorities = { 'QQ-9': 1 };
      const of = (id: string) => (id in priorities ? (priorities[id] ?? null) : 3);
      vi.spyOn(app.linear, 'priority').mockImplementation(async (id) => of(id));
      vi.spyOn(app.linear, 'knownPriority').mockImplementation(of);
    });
    const toRoom = (n: number, task: string = PROMPTS.hello) =>
      app.lead.delegate({ direct: true, room: garden, task, issue: issue(n) });
    const workers = () => app.agents.list().filter((a) => a.role !== 'lead');

    it('skips a full room and its queue, saying so, but waits on the engine’s cap', async () => {
      app.settings.set('rooms.issueLimit', 1);
      await finished(await work(pip, 1));
      const q = queuedId(await work(moss, 2));
      const out = await work(moss, 9);
      expect(out).toMatch(
        /Started over Garden's limit on issues in flight: QQ-9 is Urgent in Linear\. Tell the person\./,
      );
      await finished(out);
      expect(inFlight(garden)).toEqual(['QQ-1', 'QQ-9']);
      expect(load(garden).queue.map((w) => w.id)).toEqual([q]);

      app.settings.set('engines.claude.concurrency', 1);
      const busy = await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.long });
      await expect(work(moss, 9)).rejects.toThrow(
        /QQ-9 is Urgent in Linear, which takes it over a room's limit but never an engine's cap, so it waits on that: .*1 Fake engine task is already out/,
      );
      await app.lead.cancel(delegationId(busy));
    });

    it('plans over a full room too', async () => {
      app.settings.set('rooms.issueLimit', 1);
      await finished(await work(pip, 1));
      const out = await app.lead.plan({ room: garden, task: PROMPTS.hello, issue: issue(9) });
      expect(out).toMatch(/Started over Garden's limit on issues in flight: QQ-9/);
      expect(inFlight(garden)).toEqual(['QQ-1', 'QQ-9']);
    });

    it('starts queued urgent work without force while the room is full', async () => {
      app.settings.set('rooms.issueLimit', 1);
      priorities['QQ-9'] = 3;
      await finished(await work(pip, 1));
      const q = queuedId(await work(moss, 9));
      // It became Urgent in Linear since it was queued.
      priorities['QQ-9'] = 1;
      const out = await app.lead.startQueued(q, { by: 'majordomo' });
      expect(out).toMatch(/Started over Garden's limit/);
      await finished(out);
      expect(inFlight(garden)).toEqual(['QQ-1', 'QQ-9']);
    });

    it('takes an issue Linear can’t say about as not urgent', async () => {
      app.settings.set('rooms.issueLimit', 1);
      priorities['QQ-9'] = null;
      await finished(await work(pip, 1));
      expect(await work(moss, 9)).toMatch(/Queued id/);
    });

    it('brings in a helper when the crew is busy, for that issue only, and archives it once the issue is done', async () => {
      app.settings.set('rooms.issueLimit', 2);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      // Garden has room for QQ-3, but its crew of 2 is busy, and none may be added.
      await expect(toRoom(3)).rejects.toThrow(/none is free for this/);
      const out = await toRoom(9);
      expect(out).toMatch(/helper/i);
      await finished(out);
      const helper = workers().find((a) => a.helperFor === 'QQ-9')!;
      expect(helper).toBeDefined();
      expect(
        JSON.parse(await tool('list_rooms')).find((r: { name: string }) => r.name === 'Garden'),
      ).toMatchObject({
        helpers: { [helper.name]: 'QQ-9' },
      });
      // Outside the crew: it doesn't fill it, and takes nothing else.
      await expect(
        app.lead.delegate({ direct: true, agent: helper.id, task: PROMPTS.hello, issue: issue(1) }),
      ).rejects.toThrow(/is a helper brought in for QQ-9: it takes plans and work on that issue only/);
      await expect(app.lead.delegate({ phase: 'ask', agent: helper.id, task: 'Why?' })).rejects.toThrow(
        /is a helper brought in for QQ-9/,
      );
      // More on QQ-9 goes to it, not a second helper.
      const again = await toRoom(9);
      await finished(again);
      expect(app.lead.check(delegationId(again)).agent).toBe(helper.name);
      expect(workers().filter((a) => a.helperFor)).toHaveLength(1);

      await app.time.done('QQ-9', 'majordomo');
      await until(() => !app.agents.get(helper.id));
      await until(() =>
        toMajordomo().some((t) => t.startsWith(`Archived ${helper.name}, the helper brought in for QQ-9`)),
      );
      await app.lead.cancel(delegationId(one));
      await app.lead.cancel(delegationId(two));
    });

    it('archives a helper once what it runs turns out to be a server, its issue done already', async () => {
      app.settings.set('rooms.issueLimit', 2);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await finished(await toRoom(9));
      const helper = workers().find((a) => a.helperFor === 'QQ-9')!;
      // The person asks it for a dev server, so no task is open for it.
      await app.agents.send(helper.id, FAKE_PROMPTS.server);
      await until(() => app.agents.get(helper.id)?.status === 'waiting_background');
      await app.time.done('QQ-9', 'majordomo');
      await settled();
      expect(app.agents.get(helper.id)).toBeDefined();

      // Only the helper runs it, so only its scan finds it.
      for (const s of engine.sessions) s.servers.set(FAKE_SERVER.id, 0);
      await app.agents.checkServing(helper.id);
      await until(() => !app.agents.get(helper.id));
      await app.lead.cancel(delegationId(one));
      await app.lead.cancel(delegationId(two));
    });

    it('keeps a helper while its issue is in flight, and one that can’t be archived, telling the majordomo once', async () => {
      app.settings.set('rooms.issueLimit', 2);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await finished(await toRoom(9));
      const helper = workers().find((a) => a.helperFor === 'QQ-9')!;
      app.lead.retireHelpers();
      expect(app.agents.get(helper.id)).toBeDefined();
      const archive = vi
        .spyOn(app.agents, 'archive')
        .mockRejectedValue(new Error('It has uncommitted changes.'));
      await app.time.done('QQ-9', 'majordomo');
      const kept = () =>
        toMajordomo().filter((t) => t.includes(`${helper.name}, the helper brought in for QQ-9`));
      await until(() => kept().length === 1);
      expect(kept()[0]).toMatch(/wasn't archived .*It has uncommitted changes\. Ask the person/);
      app.lead.retireHelpers();
      app.lead.retireHelpers();
      await new Promise((r) => setTimeout(r, 20));
      expect(archive).toHaveBeenCalledTimes(1);
      expect(kept()).toHaveLength(1);
      archive.mockRestore();
      await app.lead.cancel(delegationId(one));
      await app.lead.cancel(delegationId(two));
    });

    it('brings in one helper per issue: with it busy, more on the issue waits', async () => {
      app.settings.set('rooms.issueLimit', 2);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      const first = await toRoom(9, PROMPTS.long);
      const helper = workers().find((a) => a.helperFor === 'QQ-9')!;
      await expect(toRoom(9)).rejects.toThrow(new RegExp(`none is free for this.*${helper.name} is working`));
      expect(workers().filter((a) => a.helperFor)).toHaveLength(1);
      for (const out of [one, two, first]) await app.lead.cancel(delegationId(out));
    });

    it('brings in no helper round a blocked crew agent: that is the person’s to look at', async () => {
      app.settings.set('rooms.issueLimit', 2);
      for (let i = 0; i < 3; i++)
        await finished(await app.lead.delegate({ direct: true, agent: pip.id, task: FAKE_PROMPTS.fail }));
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await expect(toRoom(9)).rejects.toThrow(/none is free for this.*has failed its last 3 tasks/);
      expect(workers().filter((a) => a.helperFor)).toEqual([]);
      await app.lead.cancel(delegationId(two));
    });

    it('doesn’t hand a helper being archived more work', async () => {
      app.settings.set('rooms.issueLimit', 2);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await finished(await toRoom(9));
      const helper = workers().find((a) => a.helperFor === 'QQ-9')!;
      let archived!: () => void;
      const archive = vi
        .spyOn(app.agents, 'archive')
        .mockImplementation(() => new Promise<void>((r) => (archived = r)));
      await app.time.done('QQ-9', 'majordomo');
      await until(() => archive.mock.calls.length === 1);
      await expect(toRoom(9)).rejects.toThrow(new RegExp(`${helper.name} is being archived`));
      archived();
      archive.mockRestore();
      await app.lead.cancel(delegationId(one));
      await app.lead.cancel(delegationId(two));
    });

    it('says helpers are off when the setting is', async () => {
      app.settings.set('rooms.issueLimit', 2);
      app.settings.set('rooms.urgentHelpers', false);
      const one = await work(pip, 1, PROMPTS.long);
      const two = await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await expect(toRoom(9)).rejects.toThrow(
        /none is free for this.*QQ-9 is Urgent in Linear, but bringing in a helper agent for urgent work is off in the person's Settings/,
      );
      expect(workers()).toHaveLength(2);
      await app.lead.cancel(delegationId(one));
      await app.lead.cancel(delegationId(two));
    });
  });
});
