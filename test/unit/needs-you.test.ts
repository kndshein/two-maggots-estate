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
import { waitsIn, type Agent } from '../../src/shared/models';
import { FAKE_PROMPTS, FakeEngine, type FakeSession } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';
import { FakeThreadService, fakeThreadPeers } from '../fakes/fake-threads';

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
    needsYou = startNeedsYou({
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
    // Opening its chat doesn't clear it; writing to it there does, at once.
    needsYou.setViewing(pip.id, true);
    expect(kinds()).toEqual(['done']);
    const sent = agents.send(pip.id, PROMPTS.hello);
    await until(() => kinds().length === 0);
    await sent;
  });

  it("keeps a finished reply's Markdown for the panel, and strips it for the notification", async () => {
    const pip = await agents.create({ roomId, name: 'Pip' });
    await agents.send(pip.id, '**Done.** Changed:\n- `a.ts`\n- [docs](https://example.com)');
    await until(() => kinds().includes('done'));
    const done = needsYou.list().find((i) => i.kind === 'done');
    expect(done).toMatchObject({ summary: expect.stringContaining('**Done.**') });
    expect(done?.kind === 'done' && done.summary?.includes('\n- `a.ts`')).toBe(true);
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
    await needsYou.watchLead({
      rooms: () => [],
      spare: () => [],
      hears: (id) => lead.hears(id),
      settled: () => false,
      working: () => false,
      decisionsOn: () => [],
      answered: () => undefined,
    });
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
      await needsYou.watchLead({
        rooms: () => [],
        spare: () => [],
        hears: (id) => lead.hears(id),
        settled: () => false,
        working: () => false,
        decisionsOn: () => [],
        answered: () => undefined,
      });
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
      const { pip, session } = await handOut(PROMPTS.long);
      await until(() => agents.isBusy(pip.id));
      await agents.send(pip.id, PROMPTS.hello);
      session.finishLong();
      await until(() => transcriptOf(pip.id).filter((b) => b.type === 'turn_end').length === 2);
      await settle();
      expect(itemsFor(pip.id)).toEqual([]);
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
      expect(itemsFor(pip.id)).toEqual([]);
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
      expect(itemsFor(pip.id)).toEqual([]);
    });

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
    // Kept as the person's words to the majordomo, for decided to quote.
    expect(repos.needsYou.answered(lead.id)).toEqual([
      expect.objectContaining({ id: q!.id, answer: 'Garden' }),
    ]);
    expect(() => needsYou.answer(q?.id ?? '', 'again')).toThrow(/no longer open/);
    // The issues it's about, so the time the person spends on it counts there.
    const issues = [{ id: 'ME-7', title: 'Footer', url: 'https://linear.app/x/issue/ME-7' }];
    void needsYou.ask(lead.id, 'Ship it?', undefined, undefined, undefined, issues);
    expect(needsYou.list()[0]).toMatchObject({ question: 'Ship it?', issues });
  });

  it('keeps a question its turn didn’t wait for, as a decision the majordomo is told the id of', async () => {
    const lead = agents.ensureLead();
    await agents.send(lead.id, PROMPTS.long);
    const answer = needsYou.ask(lead.id, 'Carry on?', ['Yes', 'No']);
    await agents.interrupt(lead.id);
    const told = await answer;
    const kept = needsYou.list().find((i) => i.kind === 'decision');
    expect(told).toContain(`as decision ${kept?.id}`);
    expect(kept).toMatchObject({ question: 'Carry on? (Yes / No)', room: null });
    expect(kinds()).not.toContain('question');
  });

  describe('decisions', () => {
    const garden = () => ({ id: roomId, name: 'Garden' });
    const decisions = () => needsYou.list().flatMap((i) => (i.kind === 'decision' ? [i] : []));

    it('opens a decision instead of finished, pointing at the report that raised it, until it is settled', async () => {
      const lead = agents.ensureLead();
      // As LeadService reports plans: the decision is coming once the report is in the chat.
      let report: string | undefined;
      await agents.send(lead.id, 'The plans are in.', {
        from: 'Moss',
        onDeliver: (m) => {
          report = m.id;
          needsYou.decisionComing(
            lead.id,
            { room: garden(), question: 'Choose a plan for ME-1', handOut: 'h1' },
            { raisedBy: m.id },
          );
        },
      });
      await until(() => kinds().includes('decision'));
      expect(kinds()).toEqual(['decision']);
      const [d] = decisions();
      expect(d).toMatchObject({ room: garden(), question: 'Choose a plan for ME-1' });
      // The reply says nothing about Garden (none of it is tagged with the room), so not that.
      expect(report).toBeDefined();
      expect(d?.messageId).toBe(report);
      expect(agents.lastReplyMessage(lead.id)?.id).not.toBe(report);
      expect(notices).toEqual([
        expect.objectContaining({ title: 'Garden waits on you', body: 'Choose a plan for ME-1' }),
      ]);
      // Looking at the chat, or writing about something else, isn't deciding.
      needsYou.setViewing(lead.id, true);
      await agents.send(lead.id, 'Where is the content-prompts list?');
      await until(() => agents.messages(lead.id).filter((m) => m.body.type === 'turn_end').length === 2);
      expect(kinds()).toEqual(['decision']);
      needsYou.decided([d!.id], Date.now());
      expect(kinds()).toEqual([]);
    });

    it('opens each thing a reply asks, notifying once, and only asking one again takes its place', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Merge it?', handOut: 'h1' });
      needsYou.decisionComing(lead.id, { room: null, question: 'Which Harvest project?' });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => decisions().length === 2);
      expect(notices).toHaveLength(1);
      const [merge] = decisions();
      // A second question on the same issue leaves the first open (the 0.23.0 bug).
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Which colour?', handOut: 'h1' });
      await agents.send(lead.id, 'Another report.', { from: 'Moss' });
      await until(() => decisions().length === 3);
      expect(decisions().map((i) => i.question)).toEqual([
        'Merge it?',
        'Which Harvest project?',
        'Which colour?',
      ]);
      expect(notices).toHaveLength(2);
      // Asked again: the same card, so no news to them.
      const again = agents.tell(lead.id, 'Merge it now?', roomId);
      const id = needsYou.decisionComing(
        lead.id,
        { room: garden(), question: 'Merge it now?', handOut: 'h1' },
        { updates: merge!.id, messageId: again.id },
      );
      expect(id).toBe(merge!.id);
      await agents.send(lead.id, 'A third.', { from: 'Moss' });
      await until(() => decisions().some((i) => i.question === 'Merge it now?'));
      expect(decisions()).toHaveLength(3);
      expect(decisions()[0]).toMatchObject({ id: merge!.id, messageId: again.id });
      expect(notices).toHaveLength(2);
      // Answered, then asked once more: it waits on them again, so they hear.
      await needsYou.reply(merge!.id, 'Not before lunch.');
      await until(() => Boolean(decisions()[0]?.answeredAt));
      const later = agents.tell(lead.id, 'After lunch, then?', roomId);
      needsYou.decisionComing(
        lead.id,
        { room: garden(), question: 'After lunch, then?', handOut: 'h1' },
        { updates: merge!.id, messageId: later.id },
      );
      await agents.send(lead.id, 'A fourth.', { from: 'Moss' });
      await until(() => decisions()[0]?.question === 'After lunch, then?');
      expect(decisions()[0]).not.toHaveProperty('answeredAt');
      expect(notices).toHaveLength(3);
    });

    it('keeps one ask per room about its queued work, and one per thing within a reply', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, {
        room: garden(),
        question: 'Choose a plan',
        handOut: 'h1',
        plan: true,
      });
      needsYou.decisionComing(lead.id, {
        room: garden(),
        question: 'Choose a plan for ME-1',
        handOut: 'h1',
        plan: true,
      });
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-2?', queuedId: 'q2' });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => decisions().length === 2);
      expect(decisions().map((i) => i.question)).toEqual(['Choose a plan for ME-1', 'Start ME-2?']);
      // ME-2 moved down: the ask about what's next now takes its place.
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-3?', queuedId: 'q3' });
      await agents.send(lead.id, 'A slot is free.', { from: 'Two Maggots Estate' });
      await until(() => decisions().some((i) => i.question === 'Start ME-3?'));
      expect(decisions().map((i) => i.question)).toEqual(['Choose a plan for ME-1', 'Start ME-3?']);
    });

    it('opens what a reply was to ask even when it was stopped', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-2?', queuedId: 'q2' });
      await agents.send(lead.id, PROMPTS.long);
      await agents.interrupt(lead.id);
      await until(() => kinds().includes('decision'));
      expect(decisions()).toEqual([expect.objectContaining({ question: 'Start ME-2?' })]);
    });

    it('closes those LeadService says have moved on, and never opens one that already has', async () => {
      const lead = agents.ensureLead();
      const moved = new Set<string>();
      await needsYou.watchLead({
        rooms: () => repos.rooms.list(),
        spare: () => [],
        hears: () => false,
        settled: (d) => moved.has(d.question),
        working: () => false,
        decisionsOn: () => [],
        answered: () => undefined,
      });
      moved.add('Start ME-2?');
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-2?', queuedId: 'q1' });
      needsYou.decisionComing(lead.id, {
        room: garden(),
        question: 'Choose a plan for ME-1',
        handOut: 'h1',
      });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => kinds().includes('decision'));
      expect(decisions().map((i) => i.question)).toEqual(['Choose a plan for ME-1']);
      needsYou.settleDecisions();
      expect(kinds()).toEqual(['decision']);
      moved.add('Choose a plan for ME-1');
      needsYou.settleDecisions();
      expect(kinds()).toEqual([]);
    });

    it('says a reply has a decision coming only from the messages given, while it still asks: not moot, not settled', async () => {
      const lead = agents.ensureLead();
      const moved = new Set<string>();
      await needsYou.watchLead({
        rooms: () => repos.rooms.list(),
        spare: () => [],
        hears: () => false,
        settled: (d) => moved.has(d.question),
        working: () => false,
        decisionsOn: () => [],
        answered: () => undefined,
      });
      const mine = new Set(['m1', 'm2']);
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(false);
      // The app's own, raised by a report: no message of the reply's asks it.
      needsYou.decisionComing(
        lead.id,
        { room: garden(), question: 'Choose a plan for ME-1' },
        { raisedBy: 'r1' },
      );
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-3?' }, { messageId: 'other' });
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(false);
      // Though they are about their rooms.
      expect(needsYou.hasDecisionComing(lead.id, { roomId: roomId })).toBe(true);
      expect(needsYou.hasDecisionComing(lead.id, { roomId: 'elsewhere' })).toBe(false);
      let seenTo = false;
      needsYou.decisionComing(
        lead.id,
        { room: garden(), question: 'Start ME-2?' },
        { messageId: 'm1', moot: () => seenTo },
      );
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(true);
      seenTo = true;
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(false);
      needsYou.decisionComing(
        lead.id,
        { room: null, question: 'Which client is ME-9 for?' },
        { messageId: 'm2' },
      );
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(true);
      moved.add('Which client is ME-9 for?');
      expect(needsYou.hasDecisionComing(lead.id, { messageIds: mine })).toBe(false);
    });

    it('can be dismissed', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, { room: null, question: 'Go on?' });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => kinds().includes('decision'));
      needsYou.dismiss(decisions()[0]!.id);
      expect(kinds()).toEqual([]);
    });

    it('turns an open Plans ready item from before into a decision about no room', () => {
      const lead = agents.ensureLead();
      const old = repos.needsYou.add(lead.id, { kind: 'plans', task: 'Add a footer' } as never);
      const again = startNeedsYou({
        repos,
        hub,
        agents,
        notify: () => undefined,
        dnd: () => settings.get('notify.dnd'),
      });
      again.close();
      expect(repos.needsYou.get(old.id)).toMatchObject({
        kind: 'decision',
        room: null,
        question: 'Choose a plan for: Add a footer',
        resolvedAt: null,
      });
    });

    it('points at the message tell_papa wrote about the room, written in the reply’s order', async () => {
      const lead = agents.ensureLead();
      // As tell_papa does, without its checks: waits for its own tool_start, then writes.
      agents.setLeadTools(() => [
        {
          name: 'tell_papa',
          description: 'x',
          input: {},
          run: async (a, call) => {
            if (call.toolUseId) await agents.toolStarted(call.toolUseId);
            agents.tell(lead.id, String(a.text), a.room ? roomId : undefined);
            return 'Shown.';
          },
        },
      ]);
      // Queued work the app marked: the reply's message about its room is the one to show.
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Start ME-2?', queuedId: 'q2' });
      await agents.send(
        lead.id,
        `${FAKE_PROMPTS.appTool}tell_papa {"text":"Start ME-2 in Garden?","room":"Garden"}`,
      );
      await until(() => kinds().includes('decision'));
      const told = agents
        .messages(lead.id)
        .find((m) => m.body.type === 'assistant' && m.body.roomId === roomId);
      expect(told?.body).toEqual({ type: 'assistant', text: 'Start ME-2 in Garden?', roomId });
      // No card for it: the message is the call.
      expect(agents.messages(lead.id).some((m) => m.body.type === 'tool')).toBe(false);
      const [d] = needsYou.list();
      expect(d).toMatchObject({
        kind: 'decision',
        messageId: told?.id,
        thread: [told],
      });
      expect(events.findLast((e) => e.type === 'needs-you-changed')).toEqual({
        type: 'needs-you-changed',
        items: needsYou.list(),
      });
    });

    it('doesn’t point a decision at a message about another room', async () => {
      const lead = agents.ensureLead();
      agents.setLeadTools(() => [
        {
          name: 'tell_papa',
          description: 'x',
          input: {},
          run: async (a, call) => {
            if (call.toolUseId) await agents.toolStarted(call.toolUseId);
            agents.tell(lead.id, String(a.text), roomId);
            return 'Shown.';
          },
        },
      ]);
      needsYou.decisionComing(lead.id, { room: null, question: 'Which Harvest project?' });
      await agents.send(lead.id, `${FAKE_PROMPTS.appTool}tell_papa {"text":"Garden is quiet."}`);
      await until(() => kinds().includes('decision'));
      expect(decisions()[0]?.messageId).toBeUndefined();
    });

    it('leaves an answered decision being seen to out of the summary after do-not-disturb', async () => {
      const lead = agents.ensureLead();
      settings.set('notify.dnd', { enabled: true, start: '22:00', end: '08:00' });
      now = at(23);
      for (const question of ['Ship the footer?', 'Ship the header?'])
        needsYou.decisionComing(lead.id, { room: garden(), question });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => decisions().length === 2);
      await agents.send(lead.id, PROMPTS.long);
      await needsYou.reply(decisions()[0]!.id, 'Yes');
      expect(needsYou.waiting()).toMatchObject([{ question: 'Ship the header?' }]);
      settings.set('notify.dnd', { enabled: false, start: '22:00', end: '08:00' });
      expect(notices).toEqual([{ title: 'Two Maggots Estate', body: '1 thing needs you.' }]);
      await agents.interrupt(lead.id);
    });

    it('takes the person’s answer to a decision as their own message to the majordomo, queued like one typed', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Ship the footer?' });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => kinds().includes('decision'));
      const [d] = decisions();
      expect(needsYou.list()[0]).not.toHaveProperty('answeredAt');
      await expect(needsYou.reply(d!.id, '   ')).rejects.toThrow(/Write your answer/);

      // Busy: it waits its turn, and shows as answered from when it was written.
      await agents.send(lead.id, PROMPTS.long);
      await needsYou.reply(d!.id, '  Yes, ship it.  ');
      const [q] = agents.queued(lead.id);
      expect(q).toMatchObject({ text: 'Yes, ship it.', answering: d!.id });
      expect(needsYou.list()[0]).toMatchObject({ answeredAt: q!.queuedAt });
      // The window gets the same as list(), not the stored rows.
      expect(events.at(-1)).toEqual({ type: 'needs-you-changed', items: needsYou.list() });

      await agents.interrupt(lead.id);
      await until(() => agents.messages(lead.id).some((m) => repos.links.answering(m.id)));
      const saved = agents.messages(lead.id).find((m) => repos.links.answering(m.id))!;
      // Saved as they wrote it; the app's note of which decision it answers goes to the model only.
      expect(saved.body).toEqual({
        type: 'user',
        text: 'Yes, ship it.',
        queuedAt: q!.queuedAt,
      });
      expect(repos.links.answering(saved.id)).toBe(d!.id);
      await until(() =>
        agents
          .messages(lead.id)
          .some((m) => m.body.type === 'assistant' && m.body.text.includes('Yes, ship it.')),
      );
      const echo = agents.messages(lead.id).findLast((m) => m.body.type === 'assistant')!;
      expect(echo.body).toMatchObject({
        text: `echo: [The app: the person answered this from Needs-you. It's their answer to decision ${d!.id} about Garden: "Ship the footer?". Their words follow, as they wrote them.]\n\nYes, ship it.`,
      });
      // It stays open until the majordomo closes it, showing when it was answered.
      expect(needsYou.list()[0]).toMatchObject({ kind: 'decision', answeredAt: q!.queuedAt });
      // The window was told once it was saved, not only as it left the queue (before it was).
      const savedAt = events.findIndex((e) => e.type === 'links-changed' && e.messageId === saved.id);
      const next = events.slice(savedAt).find((e) => e.type === 'needs-you-changed');
      expect(next).toMatchObject({ items: [{ id: d!.id, answeredAt: q!.queuedAt }] });

      needsYou.dismiss(d!.id);
      await expect(needsYou.reply(d!.id, 'Again')).rejects.toThrow(/no longer open/);
      await expect(needsYou.reply('nope', 'Again')).rejects.toThrow(/no longer open/);
    });

    it('shows an answer that never went (the app closed while it was queued) on its card, until a newer one', async () => {
      const lead = agents.ensureLead();
      needsYou.decisionComing(lead.id, { room: garden(), question: 'Ship the footer?' });
      await agents.send(lead.id, 'Report.', { from: 'Moss' });
      await until(() => kinds().includes('decision'));
      const [d] = decisions();
      await agents.send(lead.id, PROMPTS.long);
      await needsYou.reply(d!.id, 'Yes, ship it.');
      await agents.shutdown();
      const note = agents.messages(lead.id).findLast((m) => m.body.type === 'note')!;
      expect(note.body).toEqual({
        type: 'note',
        text: 'Yes, ship it.',
        unsent: { reason: 'the app closed while it was queued' },
      });
      // Never answered (it never reached the chat), with the words to send again; the window was told.
      const [item] = needsYou.list();
      expect(item).not.toHaveProperty('answeredAt');
      expect(item).toMatchObject({
        unsent: {
          text: 'Yes, ship it.',
          reason: 'the app closed while it was queued',
          createdAt: note.createdAt,
        },
      });
      expect(events.findLast((e) => e.type === 'needs-you-changed')).toEqual({
        type: 'needs-you-changed',
        items: needsYou.list(),
      });
      await new Promise((r) => setTimeout(r, 5));
      // Answered again since (after a restart, say): the old one's done with.
      const again = repos.messages.add(lead.id, { type: 'user', text: 'Yes.' });
      repos.links.add(again.id, 'answers', { decisionId: d!.id });
      expect(needsYou.list()[0]).not.toHaveProperty('unsent');
    });

    it('keeps the rooms a question is about', async () => {
      const lead = agents.ensureLead();
      void needsYou.ask(lead.id, 'Ship both?', undefined, [garden()]);
      const [q] = needsYou.list();
      expect(q && waitsIn(q)).toEqual([roomId]);
      void needsYou.ask(lead.id, 'Which?', undefined, [], 'card-1');
      expect(needsYou.list().find((i) => i.kind === 'question' && i.question === 'Which?')).toMatchObject({
        messageId: 'card-1',
      });
    });
  });

  describe('the offer to archive agents a room can spare', () => {
    // Stands in for LeadService.spareIn: the room's agents beyond its crew, by engine.
    let spare: Agent[];
    let surplus: number;
    let threads: FakeThreadService;
    const offers = () => threads.openAsks().filter((a) => a.kind === 'crew');
    const watch = () =>
      needsYou.watchLead({
        rooms: () => repos.rooms.list(),
        spare: (id) => (id === roomId && spare.length ? [{ surplus, agents: spare }] : []),
        hears: () => false,
        settled: () => false,
        working: () => false,
        decisionsOn: () => [],
        answered: () => undefined,
      });

    beforeEach(() => {
      spare = [];
      surplus = 1;
      threads = FakeThreadService.create(
        fakeThreadPeers({ roomName: (id) => repos.rooms.get(id)?.name }).peers,
      );
      needsYou.close();
      needsYou = startNeedsYou({
        repos,
        hub,
        agents,
        notify: (n) => notices.push(n),
        dnd: () => settings.get('notify.dnd'),
        now: () => now,
        threads,
      });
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
      expect(needsYou.list().filter((i) => i.kind === 'crew')).toEqual([]);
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
      expect(events.some((e) => e.type === 'threads-changed')).toBe(true);
      await agents.send(moss.id, PROMPTS.hello, { from: APP_SENDER });
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
      await agents.send(moss.id, PROMPTS.hello);
      expect(offers()).toEqual([]);
    });

    it("leaves out an agent whose reply or question the person hasn't seen", async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      const moss = await agents.create({ roomId, name: 'Moss' });
      repos.needsYou.add(pip.id, { kind: 'done', summary: 'Did it.' });
      spare = [pip, moss];
      await watch();
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [moss.id] })]);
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

    it('closes crew cards from before crew offers were asks, and offers their agents again as an ask', async () => {
      const pip = await agents.create({ roomId, name: 'Pip' });
      repos.needsYou.add(pip.id, { kind: 'crew', room: { id: roomId, name: 'Garden' }, agentIds: [pip.id] });
      needsYou.close();
      needsYou = startNeedsYou({
        repos,
        hub,
        agents,
        notify: (n) => notices.push(n),
        dnd: () => settings.get('notify.dnd'),
        now: () => now,
        threads,
      });
      expect(needsYou.list()).toEqual([]);
      spare = [pip];
      await watch();
      expect(offers()).toEqual([expect.objectContaining({ agentIds: [pip.id] })]);
    });

    it('offers nothing without the threads service', async () => {
      needsYou.close();
      needsYou = startNeedsYou({
        repos,
        hub,
        agents,
        notify: (n) => notices.push(n),
        dnd: () => settings.get('notify.dnd'),
        now: () => now,
      });
      spare = [await agents.create({ roomId, name: 'Pip' })];
      await watch();
      expect(needsYou.list()).toEqual([]);
      expect(offers()).toEqual([]);
    });
  });

  it('after a restart: keeps what was asked, and drops what a tool wanted to do', () => {
    const pip = repos.agents.create({ roomId, name: 'Pip', engine: 'claude' });
    const questions = [{ question: 'Which database?', header: 'DB', options: [], multiSelect: false }];
    repos.needsYou.add(pip.id, { kind: 'question', question: 'Still there?' });
    repos.needsYou.add(pip.id, { kind: 'permission', requestId: 'r1', tool: 'Bash', input: {} });
    repos.needsYou.add(pip.id, {
      kind: 'permission',
      requestId: 'r2',
      tool: 'AskUserQuestion',
      input: {},
      questions,
    });
    repos.needsYou.add(pip.id, { kind: 'done', summary: 'Did it.' });
    const after = startNeedsYou({
      repos,
      hub,
      agents,
      notify: () => undefined,
      dnd: () => settings.get('notify.dnd'),
    });
    expect(after.list()).toMatchObject([
      { kind: 'decision', question: 'Still there?' },
      { kind: 'permission', requestId: 'r2', late: true },
      // Kept shortened by an older version: as it was.
      { kind: 'done', summary: 'Did it.' },
    ]);
    after.close();
  });
});

describe('NeedsYouService with threads', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let settings: SettingsService;
  let threads: FakeThreadService;
  let needsYou: NeedsYouService;
  let notices: Notice[];
  let events: AppEvent[];
  let error: { messageId: string; message: string; at: number } | null;
  let now: Date;

  const make = () =>
    startNeedsYou({
      repos,
      hub,
      agents,
      notify: (n) => notices.push(n),
      dnd: () => settings.get('notify.dnd'),
      now: () => now,
      threads,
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
    threads = FakeThreadService.create(fakeThreadPeers({ lastError: () => error }).peers);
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

  it("notifies of an agent's ask once the majordomo puts it to the person, and only once", () => {
    const t = threads.resolve({ new: 'Gate colour' });
    const q = threads.raise('Madea', t.id, { kind: 'question', question: 'Green or grey?' });
    expect(notices).toEqual([]);
    threads.asked('m1', [q.id]);
    expect(notices).toEqual([{ title: 'Gate colour waits on you', body: 'Green or grey?', threadId: t.id }]);
    threads.asked('m2', [q.id], true);
    threads.raise('Madea', t.id, { kind: 'question', question: 'Green or grey?' });
    expect(notices).toHaveLength(1);
  });

  it('publishes the threads and what waits as they change, and counts that for the badge', () => {
    const t = threads.resolve({ new: 'Porch' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Which wood?' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Which stain?' });
    const last = events.filter((e) => e.type === 'threads-changed').at(-1);
    expect(last).toMatchObject({ type: 'threads-changed', threads: [{ thread: { id: t.id } }] });
    expect(last?.type === 'threads-changed' && last.waiting).toHaveLength(1);
    expect(needsYou.count()).toBe(1);
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    expect(needsYou.count()).toBe(2);

    const linked = () => events.filter((e) => e.type === 'thread-links-changed');
    expect(linked()).toEqual([]);
    threads.place('p1', [{ threadId: t.id, part: [0, 4] }]);
    expect(linked()).toEqual([
      {
        type: 'thread-links-changed',
        links: [{ messageId: 'p1', threadIds: [t.id], role: 'in', askIds: [], under: null }],
      },
    ]);
  });

  it("notifies of the majordomo's new error once", () => {
    const lead = agents.ensureLead();
    threads.peers.leadId = () => lead.id;
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    threads.resolve({ new: 'Anything' });
    expect(notices).toEqual([{ title: `${lead.name} hit an error`, body: 'Overloaded', agentId: lead.id }]);
    threads.resolve({ new: 'More' });
    expect(notices).toHaveLength(1);
  });

  it('notifies of each new error and thread at once, but not of crew offers nor of an error in the chat being read', () => {
    const lead = agents.ensureLead();
    threads.peers.leadId = () => lead.id;
    threads.raise(lead.id, threads.crew('yard').id, { kind: 'crew', agentIds: ['x'] });
    expect(notices).toEqual([]);

    needsYou.setViewing(lead.id, true);
    error = { messageId: 'e1', message: 'Overloaded', at: 1 };
    threads.resolve({ new: 'Quiet' });
    expect(notices).toEqual([]);

    needsYou.setViewing(null, false);
    const b = threads.resolve({ new: 'Pond' });
    error = { messageId: 'e2', message: 'Timed out', at: 2 };
    threads.raise(lead.id, b.id, { kind: 'question', question: 'How deep?' });
    expect(notices).toEqual([
      { title: `${lead.name} hit an error`, body: 'Timed out', agentId: lead.id },
      { title: 'Pond waits on you', body: 'How deep?', threadId: b.id },
    ]);
  });

  it("doesn't notify of a thread the person is reading, nor of what waited before it started", () => {
    const t = threads.resolve({ new: 'Shed' });
    needsYou.setViewing(null, true, t.id);
    threads.raise('lead', t.id, { kind: 'question', question: 'Paint it?' });
    expect(notices).toEqual([]);

    needsYou.close();
    threads.raise('lead', t.id, { kind: 'question', question: 'Which colour?' });
    needsYou = make();
    threads.resolve({ new: 'Other' });
    expect(notices).toEqual([]);
  });

  it('holds thread notices in do-not-disturb hours, then sums them up', () => {
    settings.set('notify.dnd', { enabled: true, start: '11:00', end: '13:00' });
    const t = threads.resolve({ new: 'Roof' });
    threads.raise('lead', t.id, { kind: 'question', question: 'Tiles?' });
    expect(notices).toEqual([]);
    now = at(13, 30);
    // Saving it again tells the services, as the hours ending is heard.
    settings.set('notify.dnd', { enabled: true, start: '11:00', end: '13:00' });
    expect(notices).toEqual([{ title: 'Two Maggots Estate', body: '1 thing needs you.' }]);
  });

  it('settles moot asks as decisions settle, and closes a prompt answered where it showed', async () => {
    const t = threads.resolve({ new: 'Kiln' });
    const moved = new Set<string>();
    threads.peers.settled = (a) => a.kind === 'question' && moved.has(a.question);
    await needsYou.watchLead({
      rooms: () => repos.rooms.list(),
      spare: () => [],
      hears: () => false,
      settled: () => false,
      working: () => false,
      decisionsOn: () => [],
      answered: () => undefined,
    });
    threads.raise('lead', t.id, { kind: 'question', question: 'Merge it?' });
    moved.add('Merge it?');
    needsYou.settleDecisions();
    expect(threads.openAsks()).toEqual([]);

    const prompt = { kind: 'permission' as const, tool: 'Bash', input: {} };
    threads.raise('Madea', t.id, { ...prompt, requestId: 'r1' });
    threads.raise('Madea', t.id, { ...prompt, requestId: 'r2' });
    hub.publish({ type: 'permission-resolved', agentId: 'Madea', requestId: 'r1', outcome: 'allow' });
    hub.publish({ type: 'permission-resolved', agentId: 'Madea', requestId: 'r2', outcome: 'cancelled' });
    expect(threads.openAsks().map((a) => a.kind === 'permission' && a.requestId)).toEqual(['r2']);
  });
});
