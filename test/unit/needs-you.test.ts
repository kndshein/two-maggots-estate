import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { fakeThreadPeers, testThreads, type TestThreads } from '../fakes/fake-threads';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Made and started, as on the app's own data folder (app.ts). */
function startNeedsYou(deps: ConstructorParameters<typeof NeedsYouService>[0]): NeedsYouService {
  const made = new NeedsYouService(deps);
  made.start();
  return made;
}

const at = (hh: number, mm = 0) => new Date(2026, 11, 3, hh, mm);
/** The changes made so far this tick have been told: they're told together, once it ends. */
const told = () => new Promise<void>((r) => setImmediate(r));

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
  let threads: TestThreads;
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
    // Over the real tables, since a real LeadService ties its hand-outs to threads by foreign key.
    threads = testThreads(fakeThreadPeers({ roomName: (id) => repos.rooms.get(id)?.name }).peers, {
      threads: repos.threads,
      asks: repos.asks,
      links: repos.threadLinks,
      messages: (ids) => repos.messages.getMany(ids),
    });
    notices = [];
    now = at(12);
    needsYou = startNeedsYou({
      hub,
      agents,
      threads,
      messages: repos.messages,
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

  const turnEnds = (id: string) => repos.messages.list(id).filter((m) => m.body.type === 'turn_end').length;

  it('tells of a finished turn, but not for the agent the person is looking at', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    needsYou.setViewing(pip.id, true);
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => turnEnds(pip.id) === 1);
    expect(notices).toEqual([]);

    needsYou.setViewing(pip.id, false);
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => notices.length === 1);
    expect(notices).toEqual([{ title: 'Pip finished', body: 'pong', agentId: pip.id }]);
    // Nothing waits: what it said is in its chat.
    expect(needsYou.count()).toBe(0);
  });

  it("strips a finished reply's Markdown for the notification", async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, '**Done.** Changed:\n- `a.ts`\n- [docs](https://example.com)');
    await until(() => notices.length === 1);
    expect(notices[0]?.body).toBe('echo: Done. Changed: a.ts docs');
  });

  it('tells of an error once, on one line, as written', async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    const message = 'Failed in __tests__\\a_b.ts\n  at line 2';
    hub.publish({ type: 'agent-event', agentId: pip.id, event: { kind: 'error', message } });
    hub.publish({
      type: 'agent-event',
      agentId: pip.id,
      event: { kind: 'turn_end', result: 'error', text: message },
    });
    expect(notices).toEqual([
      { title: 'Pip hit an error', body: 'Failed in __tests__\\a_b.ts at line 2', agentId: pip.id },
    ]);
  });

  it('tells nothing of the majordomo’s turns: its replies and errors are in its chat and its thread', async () => {
    const lead = agents.ensureLead();
    await agents.send(lead.id, PROMPTS.hello);
    await until(() => turnEnds(lead.id) === 1);
    hub.publish({ type: 'agent-event', agentId: lead.id, event: { kind: 'error', message: 'Overloaded' } });
    expect(notices).toEqual([]);
  });

  it('leaves work handed out by the majordomo to the majordomo', async () => {
    const lead = new LeadService({
      agents,
      repos,
      rooms: new RoomRegistry(repos.rooms),
      threads: () => threads,
    });
    await needsYou.watchLead({ rooms: () => [], spare: () => [], hears: (id) => lead.hears(id) });
    agents.ensureLead();
    await lead.delegate({ room: 'Garden', task: PROMPTS.hello, direct: true });
    const pip = agents.list().find((a) => a.role !== 'lead')!;
    await until(() => turnEnds(pip.id) === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(notices).toEqual([]);
  });

  describe('what a worker does after a task the majordomo handed out', () => {
    let lead: LeadService;
    let checkEveryMs: number;
    let majordomoId: string;
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const noticesFor = (id: string) => notices.filter((n) => n.agentId === id);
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
        threads: () => threads,
        get checkEveryMs() {
          return checkEveryMs;
        },
        wakeMs: 30,
      });
      majordomoId = agents.ensureLead().id;
      await needsYou.watchLead({ rooms: () => [], spare: () => [], hears: (id) => lead.hears(id) });
    });

    it('a turn after the cap: no notice, and the majordomo hears what it said', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      session.finishBackground({ wake: true });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toContain('PR #12 is open');
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a failed turn after the cap: no notice, and the majordomo hears the error', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      ownTurn(session, { kind: 'turn_end', result: 'error', text: 'API overloaded' });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toContain('hit an error after its task was reported: API overloaded');
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    for (const phase of ['work', 'plan', 'ask'] as const) {
      it(`a turn it starts by itself after a ${phase} task: no notice, and the majordomo hears`, async () => {
        const { pip, session } = await handOut(PROMPTS.hello, phase);
        await ended(pip.id);
        ownTurn(session, { kind: 'turn_end', result: 'success' });
        await until(() => toMajordomo('Pip').length === 2);
        expect(toMajordomo('Pip')[1]).toContain('said more after its task was reported');
        expect(toMajordomo('Pip')[1]).toContain('Also opened PR #12.');
        await settle();
        expect(noticesFor(pip.id)).toEqual([]);
      });
    }

    it('a cancelled task: no notice for the turn it ends, nor for one after', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      const d = taskOf(pip.id)!;
      await lead.cancel(d.id);
      await until(() => !agents.isBusy(pip.id));
      ownTurn(session, { kind: 'turn_end', result: 'success' });
      await until(() => toMajordomo('Pip').some((t) => t.includes('after its task was cancelled')));
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a turn that ends well just after its task was cancelled: no notice, the majordomo hears', async () => {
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
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a turn the person starts in a running task is still the task’s', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      await agents.send(pip.id, PROMPTS.hello);
      session.finishLong();
      await until(() => transcriptOf(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a message the person sends in the millisecond its task ends is still the task’s', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      // One clock reading for the message and the task's end: which came first decides.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        await agents.send(pip.id, PROMPTS.hello);
        session.finishLong();
        await until(() => transcriptOf(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      } finally {
        clock.mockRestore();
      }
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a message that couldn’t be sent as its task ended leaves what follows the task’s', async () => {
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      // The task ends while the message goes out, then the send fails: it becomes a note.
      session.send = async () => {
        session.finishLong();
        await until(() => taskOf(pip.id)?.status !== 'running');
        throw new Error('This session has ended');
      };
      await expect(agents.send(pip.id, PROMPTS.hello)).rejects.toThrow(/ended/);
      ownTurn(session, { kind: 'turn_end', result: 'success' });
      await until(() => toMajordomo('Pip').some((t) => t.includes('said more after its task was reported')));
      await settle();
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('once the person writes to it after the cap, it’s theirs: a notice, and the majordomo isn’t told', async () => {
      checkEveryMs = 40;
      const { pip, session } = await handOut(FAKE_PROMPTS.background);
      await ended(pip.id);
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => noticesFor(pip.id).length === 1);
      session.finishBackground({ wake: true });
      await until(() => noticesFor(pip.id).length === 2);
      await settle();
      expect(toMajordomo('Pip')).toHaveLength(1);
    });

    it('the person’s own chat with an agent that had tasks before is told as usual', async () => {
      const { pip } = await handOut(PROMPTS.hello);
      await ended(pip.id);
      await agents.send(pip.id, PROMPTS.hello);
      await until(() => noticesFor(pip.id).length > 0);
      expect(toMajordomo('Pip')).toHaveLength(1);
    });

    it('its session failing after its task: no notice, and the majordomo hears', async () => {
      const { pip, session } = await handOut(PROMPTS.hello);
      await ended(pip.id);
      session.events.push({ kind: 'error', message: 'Claude Code exited with code 1' });
      await until(() => toMajordomo('Pip').length === 2);
      expect(toMajordomo('Pip')[1]).toBe(
        "Pip's session failed after its task was reported: Claude Code exited with code 1",
      );
      expect(noticesFor(pip.id)).toEqual([]);
    });

    it('a session failing for an agent the majordomo never used is told', async () => {
      const moss = await agents.create({ roomId, name: 'Moss' });
      await agents.send(moss.id, PROMPTS.hello);
      await until(() => noticesFor(moss.id).length > 0);
      engine.sessions.at(-1)!.events.push({ kind: 'error', message: 'Claude Code exited with code 1' });
      await until(() => noticesFor(moss.id).some((n) => n.title === 'Moss hit an error'));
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
      expect(noticesFor(moss.id).filter((n) => n.title.endsWith('hit an error'))).toEqual([]);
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
    await agents.send(pip.id, PROMPTS.hello);
    await new Promise((r) => setTimeout(r, 60));
    threads.raise(pip.id, threads.resolve({ new: 'Late' }).id, { kind: 'question', question: 'Still?' });
    expect(notices).toEqual([]);
  });

  it('holds notifications during do-not-disturb, and sums up only what still waits', async () => {
    settings.set('notify.dnd', { enabled: true, start: '22:00', end: '08:00' });
    now = at(23);
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, PROMPTS.hello);
    await until(() => turnEnds(pip.id) === 1);
    expect(notices).toEqual([]);
    // A turn that finished doesn't wait on the person: no summary for it alone.
    settings.set('notify.dnd', { enabled: false, start: '22:00', end: '08:00' });
    expect(notices).toEqual([]);

    settings.set('notify.dnd', { enabled: true, start: '22:00', end: '08:00' });
    threads.raise('lead', threads.resolve({ new: 'Hedge' }).id, { kind: 'question', question: 'How tall?' });
    await told();
    // Still in the hours: changing them to others that hold doesn't send it.
    settings.set('notify.dnd', { enabled: true, start: '21:00', end: '08:00' });
    expect(notices).toEqual([]);
    // Turned off in Settings: the summary goes at once, not at the next minute's check.
    settings.set('notify.dnd', { enabled: false, start: '21:00', end: '08:00' });
    expect(notices).toEqual([{ title: 'Two Maggots Estate', body: '1 thing needs you.' }]);
  });

  describe('the person writing in an agent’s chat', () => {
    it('answers what it asked: its live questions are let go, and its questions and late prompts close', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const t = threads.resolve({ new: 'Gate' });
      void agents.send(pip.id, FAKE_PROMPTS.question);
      await until(() => agents.openPermissions(pip.id).length === 1);
      const [live] = agents.openPermissions(pip.id);
      threads.raise(pip.id, t.id, { kind: 'question', question: 'Which hinge?' });
      // From before a restart: no longer live, so answered by a message.
      threads.peers.isLive = (ask) => ask.kind === 'permission' && ask.requestId !== 'old';
      threads.raise(pip.id, t.id, { kind: 'permission', requestId: 'old', tool: 'Bash', input: {} });
      const resolved: string[] = [];
      hub.subscribe((e) => {
        if (e.type === 'permission-resolved') resolved.push(`${e.requestId}:${e.outcome}`);
      });
      await agents.send(pip.id, 'Brass, and go ahead.');
      expect(resolved).toEqual([`${live!.requestId}:deny`]);
      expect(threads.openAsks({ agentId: pip.id })).toEqual([]);
    });

    it('leaves them open when the majordomo writes, or for the majordomo’s own chat', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const lead = agents.ensureLead();
      const t = threads.resolve({ new: 'Gate' });
      threads.raise(pip.id, t.id, { kind: 'question', question: 'Which hinge?' });
      threads.raise(lead.id, t.id, { kind: 'question', question: 'Paint it?' });
      await agents.send(pip.id, PROMPTS.hello, { from: 'Majordomo' });
      await agents.send(lead.id, PROMPTS.hello);
      expect(threads.openAsks().map((a) => a.kind === 'question' && a.question)).toEqual([
        'Which hinge?',
        'Paint it?',
      ]);
    });
  });

  describe('the offer to archive agents a room can spare', () => {
    // Stands in for LeadService.spareIn: the room's agents beyond its crew, by engine.
    let spare: Agent[];
    let surplus: number;
    const offers = () => threads.openAsks().filter((a) => a.kind === 'crew');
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

    it("offers, quietly, as many as the room has over its crew, as the app's ask in the room's crew thread", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      spare = [pip, moss];
      await watch();
      const [offer] = offers();
      expect(offers()).toEqual([
        expect.objectContaining({ agentId: APP_SENDER, agentIds: [pip.id], waitsOn: 'papa' }),
      ]);
      expect(threads.get(offer!.threadId)).toMatchObject({ title: 'Crew: Garden', roomId, crew: true });
      expect(notices).toEqual([]);
      surplus = 2;
      await needsYou.reviewCrew(true, roomId);
      // Added to in place: the same ask, so still one card.
      expect(offers()).toEqual([expect.objectContaining({ id: offer!.id, agentIds: [pip.id, moss.id] })]);
      expect(notices).toEqual([]);
    });

    it("only narrows the offer on a change that can't bring one up, and withdraws it once none is left", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      await watch();
      spare = [pip, moss];
      surplus = 2;
      // Made by hand: no offer.
      await needsYou.reviewCrew(false);
      expect(offers()).toEqual([]);
      await needsYou.reviewCrew(true);
      const [offer] = offers();
      spare = [moss, await agents.create({ roomId, name: 'Fern' })];
      await needsYou.reviewCrew(false);
      expect(offers()).toEqual([expect.objectContaining({ id: offer!.id, agentIds: [moss.id] })]);
      spare = [];
      await needsYou.reviewCrew(false);
      expect(offers()).toEqual([]);
      // Withdrawn, not kept: the person never chose, so a later offer of the same agent comes up.
      const [closed] = threads.history(offer!.threadId).asks;
      expect(closed).toMatchObject({ id: offer!.id, agentIds: [moss.id] });
      expect(closed).not.toHaveProperty('kept');
      spare = [moss];
      surplus = 1;
      await needsYou.reviewCrew(true);
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id], threadId: offer!.threadId })]);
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
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
      await told();
      expect(events.some((e) => e.type === 'threads-changed')).toBe(true);
      await agents.send(moss.id, PROMPTS.hello, { from: APP_SENDER });
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
      await agents.send(moss.id, PROMPTS.hello);
      expect(offers()).toEqual([]);
    });

    it('leaves out an agent with an ask open, and offers it once the ask closes', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      const q = threads.raise(pip.id, threads.resolve({ new: 'Fence' }).id, {
        kind: 'question',
        question: 'Which posts?',
      });
      spare = [pip, moss];
      surplus = 2;
      await watch();
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
      threads.dismiss(q.id);
      await until(() => offers()[0]?.agentIds.length === 2);
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [pip.id, moss.id] })]);
    });

    it('keeps the agents kept, until another is spare', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      spare = [pip];
      await watch();
      threads.dismiss(offers()[0]!.id);
      expect(offers()).toEqual([]);
      await needsYou.reviewCrew(true);
      expect(offers()).toEqual([]);
      const moss = await agents.create({ roomId, name: 'Moss' });
      spare = [moss];
      await needsYou.reviewCrew(true);
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
    });

    it("reviews a room when its limit changes, and withdraws its offer when it's removed", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      await watch();
      spare = [pip];
      repos.rooms.update(roomId, { issueLimit: 1 });
      hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
      await until(() => offers().length === 1);
      repos.rooms.remove(roomId);
      hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
      await until(() => offers().length === 0);
    });
  });
});

describe('NeedsYouService with threads', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let settings: SettingsService;
  let threads: TestThreads;
  let needsYou: NeedsYouService;
  let notices: Notice[];
  let events: AppEvent[];
  let error: { messageId: string; message: string; at: number } | null;
  let now: Date;

  const make = () =>
    startNeedsYou({
      hub,
      agents,
      notify: (n) => notices.push(n),
      dnd: () => settings.get('notify.dnd'),
      now: () => now,
      threads,
      messages: repos.messages,
    });

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-nyt-')));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    settings = new SettingsService({ store: repos.settings, hub });
    events = [];
    hub.subscribe((e) => events.push(e));
    const rooms = new RoomRegistry(repos.rooms);
    rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: new FakeEngine() },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      leadDir: join(dir, 'majordomo'),
    });
    error = null;
    threads = testThreads(fakeThreadPeers({ lastError: () => error }).peers);
    notices = [];
    now = at(12);
    needsYou = make();
  });

  afterEach(async () => {
    needsYou.close();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("notifies of an agent's ask once the majordomo puts it to the person, and only once", async () => {
    const t = threads.resolve({ new: 'Gate colour' });
    const q = threads.raise('Madea', t.id, { kind: 'question', question: 'Green or grey?' });
    await told();
    expect(notices).toEqual([]);
    threads.asked('m1', [q.id]);
    await told();
    expect(notices).toEqual([{ title: 'Gate colour waits on you', body: 'Green or grey?', threadId: t.id }]);
    threads.asked('m2', [q.id], true);
    threads.raise('Madea', t.id, { kind: 'question', question: 'Green or grey?' });
    await told();
    expect(notices).toHaveLength(1);
  });

  it('works out the threads once for the changes made together, not again for what waits', async () => {
    const t = threads.resolve({ new: 'Shed' });
    await told();
    const worked = vi.spyOn(threads, 'summaries');
    const changes = () => events.filter((e) => e.type === 'threads-changed');
    const before = changes().length;
    const q = threads.raise('lead', t.id, { kind: 'question', question: 'Which roof?' });
    threads.place('m1', [{ threadId: t.id }]);
    threads.asked('m1', [q.id]);
    threads.fold(['r1', 'r2'], 'm1');
    expect(changes()).toHaveLength(before);
    await told();
    expect(changes()).toHaveLength(before + 1);
    expect(worked).toHaveBeenCalledTimes(1);
  });

  it('tells the window which threads changed, or that any may have', async () => {
    const t = threads.resolve({ new: 'Stable' });
    const u = threads.resolve({ new: 'Paddock' });
    await told();
    const last = () => events.filter((e) => e.type === 'threads-changed').at(-1);
    threads.place('m1', [{ threadId: t.id }]);
    threads.raise('lead', u.id, { kind: 'question', question: 'Which gate?' });
    await told();
    expect(last()).toMatchObject({ changed: expect.arrayContaining([t.id, u.id]) });
    threads.roomRemoved();
    await told();
    expect(last()).not.toHaveProperty('changed');
  });

  it('tells nothing of changes made just before it closes', async () => {
    threads.resolve({ new: 'Coop' });
    needsYou.close();
    events = [];
    await told();
    expect(events).toEqual([]);
  });

  it('publishes the threads and what waits as they change, and counts that for the badge', async () => {
    const t = threads.resolve({ new: 'Porch' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Which wood?' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Which stain?' });
    await told();
    const last = events.filter((e) => e.type === 'threads-changed').at(-1);
    expect(last).toMatchObject({ type: 'threads-changed', threads: [{ thread: { id: t.id } }] });
    expect(last?.type === 'threads-changed' && last.waiting).toHaveLength(1);
    expect(needsYou.count()).toBe(1);
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    expect(needsYou.count()).toBe(2);

    const linked = () => events.filter((e) => e.type === 'thread-links-changed');
    expect(linked()).toEqual([]);
    threads.place('p1', [{ threadId: t.id, part: [0, 4] }]);
    await told();
    expect(linked()).toEqual([
      {
        type: 'thread-links-changed',
        links: [{ messageId: 'p1', threadIds: [t.id], role: 'in', askIds: [], under: null }],
      },
    ]);
  });

  it("notifies of the majordomo's new error once", async () => {
    const lead = agents.ensureLead();
    threads.peers.leadId = () => lead.id;
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    threads.resolve({ new: 'Anything' });
    await told();
    expect(notices).toEqual([{ title: `${lead.name} hit an error`, body: 'Overloaded', agentId: lead.id }]);
    threads.resolve({ new: 'More' });
    await told();
    expect(notices).toHaveLength(1);
  });

  it('notifies of each new error and thread at once, but not of crew offers nor of an error in the chat being read', async () => {
    const lead = agents.ensureLead();
    threads.peers.leadId = () => lead.id;
    threads.raise(lead.id, threads.crew('yard').id, { kind: 'crew', agentIds: ['x'] });
    await told();
    expect(notices).toEqual([]);

    needsYou.setViewing(lead.id, true);
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    threads.resolve({ new: 'Quiet' });
    await told();
    expect(notices).toEqual([]);

    needsYou.setViewing(null, false);
    const b = threads.resolve({ new: 'Pond' });
    error = { messageId: 'e2', message: 'Timed out', at: 2 };
    threads.raise(lead.id, b.id, { kind: 'question', question: 'How deep?' });
    await told();
    expect(notices).toEqual([
      { title: `${lead.name} hit an error`, body: 'Timed out', agentId: lead.id },
      { title: 'Pond waits on you', body: 'How deep?', threadId: b.id },
    ]);
  });

  it("doesn't notify of a thread the person is reading, nor of what waited before it started", async () => {
    const t = threads.resolve({ new: 'Shed' });
    needsYou.setViewing(null, true, t.id);
    threads.raise('lead', t.id, { kind: 'question', question: 'Paint it?' });
    await told();
    expect(notices).toEqual([]);

    needsYou.close();
    threads.raise('lead', t.id, { kind: 'question', question: 'Which colour?' });
    needsYou = make();
    threads.resolve({ new: 'Other' });
    await told();
    expect(notices).toEqual([]);
  });

  it('holds thread notices in do-not-disturb hours, then sums them up', async () => {
    settings.set('notify.dnd', { enabled: true, start: '11:00', end: '13:00' });
    const t = threads.resolve({ new: 'Roof' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Tiles?' });
    await told();
    expect(notices).toEqual([]);
    now = at(13, 30);
    // Saving it again tells the services, as the hours ending is heard.
    settings.set('notify.dnd', { enabled: true, start: '11:00', end: '13:00' });
    expect(notices).toEqual([{ title: 'Two Maggots Estate', body: '1 thing needs you.' }]);
  });

  it('closes a prompt answered where it showed, but not one cut off', () => {
    const t = threads.resolve({ new: 'Kiln' });
    const prompt = { kind: 'permission' as const, tool: 'Bash', input: {} };
    threads.raise('Madea', t.id, { ...prompt, requestId: 'r1' });
    threads.raise('Madea', t.id, { ...prompt, requestId: 'r2' });
    hub.publish({ type: 'permission-resolved', agentId: 'Madea', requestId: 'r1', outcome: 'allow' });
    hub.publish({ type: 'permission-resolved', agentId: 'Madea', requestId: 'r2', outcome: 'cancelled' });
    expect(threads.openAsks().map((a) => a.kind === 'permission' && a.requestId)).toEqual(['r2']);
  });
});
