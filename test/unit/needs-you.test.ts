import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager, APP_SENDER } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { LeadService } from '../../src/core/lead/lead-service';
import { NeedsYouService, type Notice } from '../../src/core/notify/needs-you';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { SettingsService } from '../../src/core/settings/settings-service';
import { inDoNotDisturb } from '../../src/shared/settings';
import type { AgentEvent } from '../../src/core/engines/types';
import type { AppEvent } from '../../src/shared/ipc';
import type { Agent } from '../../src/shared/models';
import { FAKE_PROMPTS, FakeEngine, type FakeSession } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const at = (hh: number, mm = 0) => new Date(2026, 11, 3, hh, mm);

describe('do-not-disturb hours', () => {
  it('handles windows inside a day and across midnight', () => {
    const night = { enabled: true, start: '22:00', end: '08:00' };
    expect(inDoNotDisturb(night, at(23))).toBe(true);
    expect(inDoNotDisturb(night, at(7, 59))).toBe(true);
    expect(inDoNotDisturb(night, at(8))).toBe(false);
    expect(inDoNotDisturb(night, at(12))).toBe(false);
    const lunch = { enabled: true, start: '12:00', end: '13:00' };
    expect(inDoNotDisturb(lunch, at(12, 30))).toBe(true);
    expect(inDoNotDisturb(lunch, at(13))).toBe(false);
    expect(inDoNotDisturb({ ...lunch, enabled: false }, at(12, 30))).toBe(false);
  });
});

describe('NeedsYouService', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let needsYou: NeedsYouService;
  let settings: SettingsService;
  let notices: Notice[];
  let events: AppEvent[];
  let now: Date;
  let roomId: string;
  let engine: FakeEngine;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-ny-')));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    settings = new SettingsService({ store: repos.settings, hub });
    events = [];
    hub.subscribe((e) => events.push(e));
    const rooms = new RoomRegistry(repos.rooms);
    roomId = rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' }).id;
    agents = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: (engine = new FakeEngine()) },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      leadDir: join(dir, 'majordomo'),
    });
    notices = [];
    now = at(12);
    needsYou = new NeedsYouService({
      repos,
      hub,
      agents,
      notify: (n) => notices.push(n),
      dnd: () => settings.get('notify.dnd'),
      now: () => now,
    });
  });

  afterEach(async () => {
    needsYou.close();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const kinds = () => needsYou.list().map((i) => i.kind);

  it('lists a permission prompt until it is answered, and notifies', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, PROMPTS.toolAllow);
    await until(() => kinds().includes('permission'));
    expect(notices[0]).toMatchObject({ title: 'Pip needs you', agentId: pip.id });
    expect(events.some((e) => e.type === 'needs-you-changed')).toBe(true);
    const item = needsYou.list()[0];
    if (item?.kind !== 'permission') throw new Error('expected a permission');
    expect(() => needsYou.dismiss(item.id)).toThrow(/needs an answer/);
    agents.respondPermission(item.requestId, { behavior: 'allow' });
    await until(() => kinds().includes('done'));
    expect(kinds()).toEqual(['done']);
  });

  it('lists an agent’s questions as a question, with what it asks', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, FAKE_PROMPTS.question);
    await until(() => kinds().includes('permission'));
    expect(notices[0]).toMatchObject({
      title: 'Pip has a question',
      body: 'Which database?',
      agentId: pip.id,
    });
    const item = needsYou.list()[0];
    if (item?.kind !== 'permission') throw new Error('expected a permission');
    expect(item.questions?.map((q) => q.question)).toEqual(['Which database?', 'Which checks?']);
    agents.answerQuestion(item.requestId, ['Postgres', 'Lint']);
    await until(() => !kinds().includes('permission'));
  });

  it('adds a finished item, but not for the agent the person is looking at', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    needsYou.setViewing(pip.id, true);
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => repos.messages.list(pip.id).some((m) => m.body.type === 'turn_end'));
    expect(kinds()).toEqual([]);

    needsYou.setViewing(pip.id, false);
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => kinds().includes('done'));
    expect(notices.at(-1)).toMatchObject({ title: 'Pip finished', body: 'pong' });
    // Opening its chat counts as seeing it.
    needsYou.setViewing(pip.id, true);
    expect(kinds()).toEqual([]);
  });

  it("keeps a finished reply's Markdown for the panel, and strips it for the notification", async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, '**Done.** Changed:\n- `a.ts`\n- [docs](https://example.com)');
    await until(() => kinds().includes('done'));
    const done = needsYou.list().find((i) => i.kind === 'done');
    expect(done).toMatchObject({ summary: expect.stringContaining('**Done.**') });
    expect(done?.kind === 'done' && done.summary.includes('\n- `a.ts`')).toBe(true);
    expect(notices.at(-1)?.body).toBe('echo: Done. Changed: a.ts docs');
  });

  it('shows error messages as written, not as Markdown', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    hub.publish({
      type: 'agent-event',
      agentId: pip.id,
      event: { kind: 'error', message: 'Failed in __tests__\\a_b.ts\n  at line 2' },
    });
    const err = needsYou.list().find((i) => i.kind === 'error');
    expect(err).toMatchObject({ message: 'Failed in __tests__\\a_b.ts\n  at line 2' });
    expect(notices.at(-1)?.body).toBe('Failed in __tests__\\a_b.ts at line 2');
  });

  it('leaves work handed out by the majordomo to the majordomo', async () => {
    const lead = new LeadService({ agents, repos, rooms: new RoomRegistry(repos.rooms) });
    await needsYou.watchLead({ rooms: () => [], spare: () => [], hears: (id) => lead.hears(id) });
    agents.ensureLead();
    await lead.delegate({ room: 'Garden', task: PROMPTS.hello, direct: true });
    const majordomo = agents.lead();
    // The worker's finish goes to the majordomo, whose own finished turn is what the person hears about.
    await until(() => needsYou.list().some((i) => i.agentId === majordomo?.id && i.kind === 'done'));
    expect(needsYou.list().map((i) => i.agentId)).toEqual([majordomo?.id]);
  });

  describe('what a worker does after a task the majordomo handed out', () => {
    let lead: LeadService;
    let checkEveryMs: number;
    let majordomoId: string;
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const itemsFor = (id: string) => needsYou.list().filter((i) => i.agentId === id);
    const toMajordomo = (name: string) =>
      repos.messages
        .list(majordomoId)
        .map((m) => m.body)
        .flatMap((b) => (b.type === 'user' && b.from === name ? [b.text] : []));
    const transcriptOf = (id: string) => repos.messages.list(id).map((m) => m.body);
    const taskOf = (id: string) => repos.delegations.list({ workerAgentId: id })[0];
    /** Hands Pip a task and waits for it to end (closed, at the cap or not). */
    const handOut = async (task: string, phase: 'work' | 'plan' | 'ask' = 'work') => {
      await lead.delegate({ room: 'Garden', name: 'Pip', task, direct: true, phase });
      const pip = agents.list().find((a) => a.name === 'Pip') as Agent;
      const session = engine.sessions.at(-1)!;
      return { pip, session };
    };
    const ended = async (id: string) => {
      await until(() => taskOf(id)?.status !== 'running');
      await until(() => toMajordomo('Pip').length === 1);
    };
    /** A turn Claude starts by itself, as it does when background work ends. */
    const ownTurn = (session: FakeSession, end: AgentEvent) => {
      session.events.push({ kind: 'status', status: 'thinking' });
      session.events.push({ kind: 'assistant_text', text: 'Also opened PR #12.' });
      session.events.push(end);
    };

    beforeEach(async () => {
      checkEveryMs = 60_000;
      lead = new LeadService({
        agents,
        repos,
        rooms: new RoomRegistry(repos.rooms),
        get checkEveryMs() {
          return checkEveryMs;
        },
        wakeMs: 30,
      });
      majordomoId = agents.ensureLead().id;
      await needsYou.watchLead({ rooms: () => [], spare: () => [], hears: (id) => lead.hears(id) });
    });

    it('a turn after the cap: no item, and the majordomo hears what it said', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      session.finishBackground({ wake: true });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toContain('PR #12 is open');
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
    });

    it('a failed turn after the cap: no item, and the majordomo hears the error', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      ownTurn(session, { kind: 'turn_end', result: 'error', text: 'API overloaded' });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toContain('hit an error after its task was reported: API overloaded');
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
    });

    for (const phase of ['work', 'plan', 'ask'] as const) {
      it(`a turn it starts by itself after a ${phase} task: no item, and the majordomo hears`, async () => {
        const { pip, session } = await handOut(PROMPTS.hello, phase);
        await ended(pip.id);
        ownTurn(session, { kind: 'turn_end', result: 'success' });
        await until(() => toMajordomo('Pip').length === 2);
        expect(toMajordomo('Pip')[1]).toContain('said more after its task was reported');
        expect(toMajordomo('Pip')[1]).toContain('Also opened PR #12.');
        await settle();
        expect(itemsFor(pip.id)).toEqual([]);
      });
    }

    it('a cancelled task: no item for the turn it ends, nor for one after', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      const d = taskOf(pip.id)!;
      await lead.cancel(d.id);
      await until(() => !agents.isBusy(pip.id));
      ownTurn(session, { kind: 'turn_end', result: 'success' });
      await until(() => toMajordomo('Pip').some((t) => t.includes('after its task was cancelled')));
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
    });

    it('a turn that ends well just after its task was cancelled: no item, the majordomo hears', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      // The interrupt comes too late: the turn ends as if it hadn't.
      const interrupt = session.interrupt.bind(session);
      session.interrupt = async () => undefined;
      await lead.cancel(taskOf(pip.id)!.id);
      session.events.push({ kind: 'assistant_text', text: 'Counted.' });
      session.events.push({ kind: 'turn_end', result: 'success' });
      await until(() => toMajordomo('Pip').some((t) => t.includes('after its task was cancelled')));
      await interrupt();
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
    });

    it('a turn the person starts in a running task is still the task’s', async () => {
      const { pip } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => transcriptOf(pip.id).filter((b) => b.type === 'turn_end').length === 2, 10_000);
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
    }, 15_000);

    it('once the person writes to it after the cap, it’s theirs: an item, and the majordomo isn’t told', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => itemsFor(pip.id).some((i) => i.kind === 'done'));
      needsYou.dismiss(itemsFor(pip.id)[0]!.id);
      session.finishBackground({ wake: true });
      await until(() => itemsFor(pip.id).some((i) => i.kind === 'done'));
      await settle();
      expect(toMajordomo('Pip')).toHaveLength(1);
    });

    it('the person’s own chat with an agent that had tasks before raises items as usual', async () => {
      const { pip } = await handOut(PROMPTS.hello);
      await ended(pip.id);
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => itemsFor(pip.id).some((i) => i.kind === 'done'));
      expect(toMajordomo('Pip')).toHaveLength(1);
    });

    it('its session failing after its task: no item, and the majordomo hears', async () => {
      const { pip, session } = await handOut(PROMPTS.hello);
      await ended(pip.id);
      session.events.push({ kind: 'error', message: 'Claude Code exited with code 1' });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toBe(
        "Pip's session failed after its task was reported: Claude Code exited with code 1",
      );
      expect(itemsFor(pip.id)).toEqual([]);
    });

    it('a session failing for an agent the majordomo never used raises an item', async () => {
      const moss = await agents.create({ roomId, name: 'Moss' });
      await agents.send(moss.id, PROMPTS.hello);
      await until(() => itemsFor(moss.id).some((i) => i.kind === 'done'));
      engine.sessions.at(-1)!.events.push({ kind: 'error', message: 'Claude Code exited with code 1' });
      await until(() => itemsFor(moss.id).some((i) => i.kind === 'error'));
      expect(toMajordomo('Moss')).toEqual([]);
    });

    it('a hand-off that fails: the error its session reports is the majordomo’s', async () => {
      const moss = await agents.create({ roomId, name: 'Moss' });
      await agents.send(moss.id, PROMPTS.hello);
      await until(() => !agents.isBusy(moss.id));
      const session = engine.sessions.at(-1)!;
      (session as unknown as { failSends: boolean }).failSends = true;
      await lead.delegate({ agent: 'Moss', task: PROMPTS.hello, direct: true }).catch(() => undefined);
      await until(() => taskOf(moss.id)?.status === 'failed');
      session.events.push({ kind: 'error', message: 'This session has ended' });
      await until(() => toMajordomo('Moss').length === 1);
      expect(toMajordomo('Moss')[0]).toBe(
        "Moss's session failed after its task failed: This session has ended",
      );
      expect(itemsFor(moss.id).filter((i) => i.kind === 'error')).toEqual([]);
    });

    it('hears a worker the same way just before its task closes as just after', async () => {
      // As Needs you sees it: the hub has the turn's end before LeadService closes the task.
      let before: boolean | undefined;
      hub.subscribe((e) => {
        if (e.type === 'agent-event' && e.event.kind === 'turn_end' && before === undefined) {
          before = lead.hears(e.agentId);
          expect(taskOf(e.agentId)?.status).toBe('running');
        }
      });
      const { pip } = await handOut(PROMPTS.hello);
      await ended(pip.id);
      expect(before).toBe(true);
      expect(lead.hears(pip.id)).toBe(true);
    });
  });

  it('stops listening once closed, as the app quits', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    needsYou.close();
    hub.publish({ type: 'agent-event', agentId: pip.id, event: { kind: 'error', message: 'Stopped' } });
    hub.publish({ type: 'agent-event', agentId: pip.id, event: { kind: 'turn_end', result: 'success' } });
    await agents.send(pip.id, PROMPTS.hello);
    await new Promise((r) => setTimeout(r, 60));
    expect(needsYou.list()).toEqual([]);
  });

  it('holds notifications during do-not-disturb, then sends one summary', async () => {
    settings.set('notify.dnd', { enabled: true, start: '22:00', end: '08:00' });
    now = at(23);
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => kinds().includes('done'));
    expect(notices).toEqual([]);
    // Still in the hours: changing them to others that hold doesn't send it.
    settings.set('notify.dnd', { enabled: true, start: '21:00', end: '08:00' });
    expect(notices).toEqual([]);
    // Turned off in Settings: the summary goes at once, not at the next minute's check.
    settings.set('notify.dnd', { enabled: false, start: '21:00', end: '08:00' });
    expect(notices).toEqual([{ title: 'Two Maggots Estate', body: '1 thing needs you.' }]);
  });

  it('asks the person a question and hands back the answer', async () => {
    const lead = agents.ensureLead();
    const answer = needsYou.ask(lead.id, 'Which room first?', ['Garden', 'Workshop']);
    const q = needsYou.list()[0];
    expect(q).toMatchObject({
      kind: 'question',
      question: 'Which room first?',
      options: ['Garden', 'Workshop'],
    });
    expect(notices[0]).toMatchObject({ title: 'Majordomo has a question' });
    needsYou.answer(q?.id ?? '', 'Garden');
    await expect(answer).resolves.toBe('Garden');
    expect(needsYou.list()).toEqual([]);
    expect(() => needsYou.answer(q?.id ?? '', 'again')).toThrow(/no longer open/);
  });

  it('tells a waiting question that no answer came when the turn ends', async () => {
    const lead = agents.ensureLead();
    await agents.send(lead.id, PROMPTS.long);
    const answer = needsYou.ask(lead.id, 'Carry on?');
    await agents.interrupt(lead.id);
    await expect(answer).resolves.toMatch(/didn't answer/);
    expect(needsYou.list().filter((i) => i.kind === 'question')).toEqual([]);
  });

  it('raises Plans ready instead of finished for the comparison, until the person writes to the majordomo', async () => {
    const lead = agents.ensureLead();
    needsYou.plansComing(lead.id, 'Add a footer');
    await agents.send(lead.id, 'The plans are in.', { from: 'Moss' });
    await until(() => kinds().includes('plans'));
    expect(kinds()).toEqual(['plans']);
    expect(notices).toEqual([
      expect.objectContaining({ title: 'Plans are ready', body: 'Choose one for: Add a footer' }),
    ]);
    // Looking at the chat isn't choosing.
    needsYou.setViewing(lead.id, true);
    expect(kinds()).toEqual(['plans']);
    await agents.send(lead.id, 'Go with Pip.');
    await until(() => !kinds().includes('plans'));
  });

  it('names both tasks when two rounds of plans share one comparison', async () => {
    const lead = agents.ensureLead();
    needsYou.plansComing(lead.id, 'Add a footer');
    needsYou.plansComing(lead.id, 'Fix the header');
    await agents.send(lead.id, 'The plans are in.', { from: 'Moss' });
    await until(() => kinds().includes('plans'));
    expect(notices).toEqual([
      expect.objectContaining({ body: 'Choose one for: Add a footer; Fix the header' }),
    ]);
  });

  it("doesn't clear Plans ready for a message written before the plans were shown", async () => {
    const lead = agents.ensureLead();
    needsYou.plansComing(lead.id, 'Add a footer');
    await agents.send(lead.id, 'The plans are in.', { from: 'Moss' });
    await until(() => kinds().includes('plans'));
    // A message from the queue, written while the comparison was still being written.
    const written = needsYou.list()[0]!.createdAt - 1000;
    repos.messages.add(lead.id, { type: 'user', text: 'Also keep it small.', queuedAt: written });
    hub.publish({
      type: 'message',
      message: {
        ...repos.messages.list(lead.id).at(-1)!,
        body: { type: 'user', text: 'x', queuedAt: written },
      },
    });
    expect(kinds()).toEqual(['plans']);
  });

  describe('the offer to archive agents a room can spare', () => {
    // Stands in for LeadService.spareIn: the room's agents beyond its crew, by engine.
    let spare: Agent[];
    let surplus: number;
    const crewCards = () => needsYou.list().filter((i) => i.kind === 'crew');
    const watch = () =>
      needsYou.watchLead({
        rooms: () => repos.rooms.list(),
        spare: (id) => (id === roomId && spare.length ? [{ surplus, agents: spare }] : []),
        hears: () => false,
      });

    beforeEach(() => {
      spare = [];
      surplus = 1;
    });

    it('offers, quietly, as many as the room has over its crew, under the first', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      spare = [pip, moss];
      await watch();
      expect(crewCards()).toEqual([
        expect.objectContaining({
          agentId: pip.id,
          room: { id: roomId, name: 'Garden' },
          agentIds: [pip.id],
        }),
      ]);
      expect(notices).toEqual([]);
      surplus = 2;
      await needsYou.reviewCrew(true, roomId);
      expect(crewCards()).toEqual([expect.objectContaining({ agentIds: [pip.id, moss.id] })]);
    });

    it("only narrows the offer on a change that can't bring one up", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      await watch();
      spare = [pip, moss];
      surplus = 2;
      // Made by hand: no offer.
      await needsYou.reviewCrew(false);
      expect(crewCards()).toEqual([]);
      await needsYou.reviewCrew(true);
      spare = [moss, await agents.create({ roomId, name: 'Fern' })];
      await needsYou.reviewCrew(false);
      expect(crewCards()).toEqual([expect.objectContaining({ agentId: moss.id, agentIds: [moss.id] })]);
      spare = [];
      await needsYou.reviewCrew(false);
      expect(crewCards()).toEqual([]);
    });

    it('drops an agent from the offer when it gets new work, not for the nudge after background work', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      spare = [pip, moss];
      surplus = 2;
      await watch();
      spare = [];
      events = [];
      await agents.send(pip.id, PROMPTS.hello, { from: 'Majordomo' });
      expect(crewCards()).toEqual([expect.objectContaining({ agentId: moss.id, agentIds: [moss.id] })]);
      expect(events.some((e) => e.type === 'needs-you-changed')).toBe(true);
      await agents.send(moss.id, PROMPTS.hello, { from: APP_SENDER });
      expect(crewCards()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
      await agents.send(moss.id, PROMPTS.hello);
      expect(crewCards()).toEqual([]);
    });

    it("leaves out an agent whose reply or question the person hasn't seen", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      repos.needsYou.add(pip.id, { kind: 'done', summary: 'Did it.' });
      spare = [pip, moss];
      await watch();
      expect(crewCards()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
    });

    it('keeps the agents kept, until another is spare', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      spare = [pip];
      await watch();
      needsYou.dismiss(crewCards()[0]!.id);
      expect(crewCards()).toEqual([]);
      expect(repos.needsYou.lastKeptCrew(roomId)?.agentIds).toEqual([pip.id]);
      await needsYou.reviewCrew(true);
      expect(crewCards()).toEqual([]);
      const moss = await agents.create({ roomId, name: 'Moss' });
      spare = [moss];
      await needsYou.reviewCrew(true);
      expect(crewCards()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
    });

    it("reviews a room when its limit changes, and closes its offer when it's removed", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      await watch();
      spare = [pip];
      repos.rooms.update(roomId, { issueLimit: 1 });
      hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
      await until(() => crewCards().length === 1);
      repos.rooms.remove(roomId);
      hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
      await until(() => crewCards().length === 0);
    });
  });

  it('drops prompts and questions left over from before a restart', () => {
    const pip = repos.agents.create({ roomId, name: 'Pip', engine: 'claude' });
    repos.needsYou.add(pip.id, { kind: 'question', question: 'Still there?' });
    repos.needsYou.add(pip.id, { kind: 'done', summary: 'Did it.' });
    const after = new NeedsYouService({
      repos,
      hub,
      agents,
      notify: () => undefined,
      dnd: () => settings.get('notify.dnd'),
    });
    expect(after.list().map((i) => i.kind)).toEqual(['done']);
    after.close();
  });
});
