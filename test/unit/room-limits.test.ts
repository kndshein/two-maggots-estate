// The limit on issues in flight per room, as the app wires it: what counts,
// the queue, the Needs-you item that asks to start it, and restarts.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Notice } from '../../src/core/notify/needs-you';
import { createApp, type App } from '../../src/main/app';
import type { Agent, IssueRef, NeedsYouItem } from '../../src/shared/models';
import { FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const issue = (n: number): IssueRef => ({
  id: `ME-${n}`,
  title: `Issue ${n}`,
  url: `https://linear.app/x/issue/ME-${n}`,
});
const delegationId = (out: string) => /Delegation id: (\S+)/.exec(out)?.[1] as string;
const queuedId = (out: string) => /Queued id: (\S+)/.exec(out)?.[1] as string;

describe('issues in flight per room', () => {
  let dir: string;
  let app: App;
  let notices: Notice[];
  let garden: string;
  let shed: string;
  let pip: Agent;
  let moss: Agent;

  const start = async () => {
    app = createApp({
      dataDir: join(dir, 'data'),
      engines: { claude: new FakeEngine() },
      notify: (n) => notices.push(n),
    });
    await app.refreshLogins();
  };

  beforeEach(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-room-limits-')));
    mkdirSync(join(dir, 'garden'));
    mkdirSync(join(dir, 'shed'));
    notices = [];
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

  const inFlight = (roomId?: string) => app.repos.delegations.issuesInFlight(roomId).map((f) => f.issue.id);
  const load = (roomId: string) => app.lead.roomLoad().find((l) => l.roomId === roomId)!;
  const work = (agent: Agent, n: number, task: string = PROMPTS.hello) =>
    app.lead.delegate({ direct: true, agent: agent.id, task, issue: issue(n) });
  const finished = (out: string) => until(() => app.lead.check(delegationId(out)).status !== 'running');
  const queuedItems = () =>
    app.needsYou.list().filter((i): i is Extract<NeedsYouItem, { kind: 'queued' }> => i.kind === 'queued');
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    app.lead
      .tools()
      .find((t) => t.name === name)!
      .run(args);
  const toMajordomo = () =>
    app.repos.messages
      .list(app.agents.lead()!.id)
      .flatMap((m) => (m.body.type === 'user' || m.body.type === 'note' ? [m.body.text] : []));

  it('counts an issue from its hand-out until it’s done, and again through rework', async () => {
    expect(inFlight()).toEqual([]);
    await finished(await work(pip, 1));
    // Its task is finished, but the issue isn't done: still in flight.
    expect(inFlight(garden)).toEqual(['ME-1']);
    expect(inFlight(shed)).toEqual([]);
    await app.time.done('ME-1', 'majordomo');
    expect(inFlight()).toEqual([]);

    await finished(await work(pip, 1));
    expect(inFlight(garden)).toEqual(['ME-1']);
    await app.time.done('ME-1', 'majordomo');
    expect(inFlight()).toEqual([]);
  });

  it('doesn’t count plans, work without an issue, or a hand-off that failed', async () => {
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
    expect(inFlight()).toEqual([]);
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
    expect(app.repos.issueTime.open('ME-4')).toEqual({ spans: [], adjustMs: 0 });
    expect(inFlight()).toEqual(['ME-4']);
    expect(await app.time.done('ME-4', 'majordomo')).toMatch(/No time was kept/);
    expect(inFlight()).toEqual([]);
    expect(app.repos.issueTime.lastCompletedAt('ME-4')).not.toBeNull();
    // Done again with nothing since: no second entry.
    expect(await app.time.done('ME-4', 'majordomo')).toMatch(/nothing to log/);
    expect(app.repos.issueTime.entries().filter((e) => e.issueId === 'ME-4')).toHaveLength(1);
  });

  it('stops counting a released issue until it’s handed out again', async () => {
    await finished(await work(pip, 5));
    // The majordomo, when the person says it was abandoned.
    expect(await tool('release_issue', { issueId: 'ME-5' })).toBe(
      "ME-5 no longer counts toward Garden's limit. It counts again if it's handed out again.",
    );
    expect(inFlight()).toEqual([]);
    await expect(tool('release_issue', { issueId: 'ME-5' })).rejects.toThrow(/isn't in flight/);
    await finished(await work(pip, 5));
    expect(inFlight()).toEqual(['ME-5']);
  });

  it('queues new work for a full room, lets follow-ups through, and never starts it on its own', async () => {
    app.settings.set('rooms.issueLimit', 1);
    const first = await work(pip, 1);
    await finished(first);
    const out = await work(moss, 2);
    expect(out).toMatch(/Garden is full: 1 of 1 issues are in flight there \(ME-1\), so this is queued/);
    expect(out).toContain("Don't set ME-2 to In Progress in Linear until it starts.");
    expect(app.repos.workQueue.list(garden)).toMatchObject([
      { position: 1, args: { agent: moss.id, issue: issue(2), engine: 'claude', direct: true } },
    ]);
    expect(app.repos.delegations.list().filter((d) => d.issue?.id === 'ME-2')).toEqual([]);
    expect(toMajordomo()).toContainEqual(expect.stringMatching(/^Queued in Garden \(#1\) for Moss/));
    // The same issue again is refused, not queued twice.
    await expect(work(pip, 2)).rejects.toThrow(/ME-2 is already queued in Garden/);
    // More work on an issue in flight there, work without an issue and plans aren't held back.
    await finished(await work(pip, 1));
    await finished(await app.lead.delegate({ direct: true, agent: pip.id, task: PROMPTS.hello }));
    await finished(
      await app.lead.delegate({ phase: 'plan', agent: pip.id, task: PROMPTS.hello, issue: issue(9) }),
    );
    // Another room has its own space.
    await finished(
      await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.hello, issue: issue(3) }),
    );
    expect(inFlight(shed)).toEqual(['ME-3']);
    // A room with work already waiting queues new work behind it.
    app.settings.set('rooms.issueLimit', 2);
    expect(await work(pip, 4)).toMatch(/queued behind it \(#2\)/);

    // Space, but nothing starts by itself.
    await app.time.done('ME-1', 'majordomo');
    await new Promise((r) => setTimeout(r, 50));
    expect(app.repos.delegations.list().filter((d) => d.issue?.id === 'ME-2')).toEqual([]);
    expect(app.repos.workQueue.list(garden)).toHaveLength(2);
  });

  it('asks to start the head of a queue only while its room and engine both have space', async () => {
    app.settings.set('rooms.issueLimit', 1);
    app.settings.set('engines.claude.concurrency', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    expect(queuedItems()).toEqual([]);

    // Space in the room: asked, with a notification and a note to the majordomo.
    await app.time.done('ME-1', 'majordomo');
    expect(queuedItems()).toMatchObject([{ roomId: garden, queuedId: q, issue: issue(2) }]);
    expect(notices).toContainEqual({
      title: 'Garden has space',
      body: 'Start ME-2 Issue 2?',
      agentId: app.agents.lead()!.id,
    });
    expect(toMajordomo()).toContainEqual(
      expect.stringMatching(/^Garden has space for its queued work on ME-2/),
    );

    // Its engine fills up (work without an issue, in another room): the item closes.
    const busy = await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.long });
    expect(queuedItems()).toEqual([]);
    // The engine frees: asked again.
    await app.lead.cancel(delegationId(busy));
    await until(() => queuedItems().length === 1);

    // Later: not asked again while the space stays.
    app.needsYou.dismiss(queuedItems()[0]!.id);
    app.settings.set('rooms.issueLimit', 1);
    expect(queuedItems()).toEqual([]);

    // Still nothing started by itself.
    expect(app.repos.delegations.list().filter((d) => d.issue?.id === 'ME-2')).toEqual([]);
  });

  it('starts queued work as handed out, re-checking first, and tells the majordomo', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    await expect(app.lead.startQueued(q, { by: 'person' })).rejects.toThrow(
      /Garden is full: 1 of 1 issues are in flight there \(ME-1\)\. Wait for one to be done. To go over the limit, the person can ask the Majordomo to start it anyway/,
    );
    await app.time.done('ME-1', 'majordomo');
    expect(queuedItems()).toHaveLength(1);

    const out = await app.lead.startQueued(q, { by: 'person' });
    expect(out).toMatch(/^Delegated to Moss/);
    await finished(out);
    expect(app.repos.workQueue.list()).toEqual([]);
    expect(queuedItems()).toEqual([]);
    expect(inFlight(garden)).toEqual(['ME-2']);
    await until(() =>
      toMajordomo().some((t) => t.startsWith('The person started queued work on ME-2 in Garden.')),
    );
    await expect(app.lead.startQueued(q, { by: 'person' })).rejects.toThrow(/gone/);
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
    expect(inFlight(garden)).toEqual(['ME-1', 'ME-2']);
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
    expect(queuedItems()).toHaveLength(1);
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
    expect(inFlight(garden)).toEqual(['ME-1']);
    expect(app.repos.workQueue.list(garden)).toMatchObject([{ id: q, args: { issue: issue(2) } }]);
    expect(queuedItems()).toEqual([]);
    await app.time.done('ME-1', 'majordomo');
    expect(queuedItems()).toMatchObject([{ queuedId: q }]);
    await finished(await app.lead.startQueued(q, { by: 'person' }));
    expect(inFlight(garden)).toEqual(['ME-2']);
  });

  it('keeps a Needs-you item open across a restart while there’s still space', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(await work(moss, 2));
    await app.time.done('ME-1', 'majordomo');
    const [item] = queuedItems();
    await app.close();
    notices = [];
    await start();
    expect(queuedItems()).toEqual([expect.objectContaining({ id: item!.id, queuedId: q })]);
    expect(notices).toEqual([]);
  });

  it('reorders and drops queued work, and lists it for the majordomo', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const a = queuedId(await work(moss, 2));
    const b = queuedId(await work(moss, 3));
    expect(await tool('move_queued', { queuedId: b, direction: 'up' })).toBe(
      "ME-3 is now #1 in its room's queue.",
    );
    expect(app.repos.workQueue.list(garden).map((q) => q.id)).toEqual([b, a]);
    const run = tool;
    expect(JSON.parse(await run('list_rooms'))).toContainEqual(
      expect.objectContaining({ name: 'Garden', inFlight: ['ME-1'], limit: 1, queued: 2 }),
    );
    expect(JSON.parse(await run('list_queue'))).toMatchObject([
      {
        room: 'Garden',
        limit: 1,
        inFlight: ['ME-1'],
        queue: [
          { queuedId: b, position: 1, issue: 'ME-3' },
          { queuedId: a, position: 2 },
        ],
      },
    ]);
    expect(await run('drop_queued', { queuedId: b })).toBe('Dropped the queued work on ME-3 in Garden.');
    expect(app.repos.workQueue.list(garden)).toMatchObject([{ id: a, position: 1 }]);
    await expect(run('start_queued', { queuedId: a })).rejects.toThrow(/Garden is full/);
    // Started anyway, when the person asks for that in chat.
    expect(await run('start_queued', { queuedId: a, force: true })).toMatch(/^Delegated to Moss/);
    expect(inFlight(garden)).toEqual(['ME-1', 'ME-2']);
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
    await app.time.done('ME-1', 'majordomo');
    // Asked about the work that can start, not the head that can't.
    expect(queuedItems()).toMatchObject([{ queuedId: next }]);
    expect((await listed()).find((q) => q.queuedId === next)?.blocked).toBeUndefined();
    await expect(app.lead.startQueued(stuck, { by: 'person' })).rejects.toThrow(/archived/);
    await finished(await app.lead.startQueued(next, { by: 'person' }));
    // Only the stuck one is left, and it doesn't make new work wait behind it.
    app.settings.set('rooms.issueLimit', 2);
    await finished(await work(pip, 4));
    expect(inFlight(garden)).toEqual(['ME-3', 'ME-4']);
  });

  it('notifies once per queued work while its room has space, however often its engine fills', async () => {
    app.settings.set('rooms.issueLimit', 1);
    app.settings.set('engines.claude.concurrency', 1);
    await finished(await work(pip, 1));
    await work(moss, 2);
    await app.time.done('ME-1', 'majordomo');
    const asked = () => notices.filter((n) => n.title === 'Garden has space').length;
    expect(asked()).toBe(1);
    for (let i = 0; i < 2; i++) {
      const busy = await app.lead.delegate({ direct: true, room: shed, task: PROMPTS.long });
      expect(queuedItems()).toEqual([]);
      await app.lead.cancel(delegationId(busy));
      await until(() => queuedItems().length === 1);
    }
    expect(asked()).toBe(1);
    expect(toMajordomo().filter((t) => t.startsWith('Garden has space'))).toHaveLength(1);
  });

  it('asks about queued work for a new agent again after a restart, once its engine is signed in', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const q = queuedId(
      await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(2) }),
    );
    await app.time.done('ME-1', 'majordomo');
    expect(queuedItems()).toMatchObject([{ queuedId: q }]);
    await app.close();
    // start() waits for the sign-in check, as the app does in the background.
    await start();
    expect(queuedItems()).toMatchObject([{ queuedId: q }]);
  });

  it('asks about the next queued work when the first is put off, and once per item', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    const a = queuedId(await work(moss, 2));
    await app.time.done('ME-1', 'majordomo');
    app.needsYou.dismiss(queuedItems()[0]!.id);
    // Put off, it doesn't hold the room: work queued behind it is asked about.
    const b = queuedId(
      await app.lead.delegate({ direct: true, room: garden, task: PROMPTS.hello, issue: issue(3) }),
    );
    expect(queuedItems()).toMatchObject([{ queuedId: b }]);
    const asked = (id: string) => notices.filter((n) => n.body.startsWith(`Start ${id} `)).length;
    expect([asked('ME-2'), asked('ME-3')]).toEqual([1, 1]);
    // The room fills up and empties again: asked again, from the top.
    await finished(await app.lead.startQueued(b, { by: 'person' }));
    expect(queuedItems()).toEqual([]);
    await app.time.done('ME-3', 'majordomo');
    expect(queuedItems()).toMatchObject([{ queuedId: a }]);
    expect(asked('ME-2')).toBe(2);
  });

  it('won’t ask an agent with queued work to plan something else', async () => {
    app.settings.set('rooms.issueLimit', 1);
    await finished(await work(pip, 1));
    await work(moss, 2);
    await expect(
      app.lead.delegate({ phase: 'plan', agent: moss.id, task: PROMPTS.hello, issue: issue(7) }),
    ).rejects.toThrow(/Moss has queued work on ME-2/);
    // Questions about the queued issue's own plan are fine.
    await finished(
      await app.lead.delegate({ phase: 'plan', agent: moss.id, task: PROMPTS.hello, issue: issue(2) }),
    );
  });
});
