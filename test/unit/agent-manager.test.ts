import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { AGENT_NAMES } from '../../src/core/agents/names';
import { fakeNameModel, madeUpName } from '../fakes/fake-names';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import type { LoginStatus } from '../../src/core/engines/types';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { AppEvent } from '../../src/shared/ipc';
import { roleForBody } from '../../src/shared/models';
import type { EffortLevel } from '../../src/shared/settings';
import { FAKE_PROMPTS, FAKE_REVIEWER, FAKE_SERVER, FakeEngine, type FakeScript } from '../fakes/fake-engine';
import { harvestEntry, listedEntries, updatedEntry } from '../fakes/fake-harvest';
import { PROMPTS } from '../fakes/scripts';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('AgentManager', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let engine: FakeEngine;
  let manager: AgentManager;
  let events: AppEvent[];
  let login: LoginStatus;
  let roomId: string;

  beforeEach(() => {
    // Full path: rooms store folders that way (no Windows short names).
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-mgr-')));
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    events = [];
    hub.subscribe((e) => events.push(e));
    engine = new FakeEngine();
    login = { ok: true, detail: 'ok' };
    const rooms = new RoomRegistry(repos.rooms);
    roomId = rooms.createRepoRoom({ path: join(dir, 'repo'), name: 'Workshop' }).id;
    manager = new AgentManager({ repos, rooms, hub, engines: { claude: engine }, loginStatus: () => login });
  });

  afterEach(async () => {
    await manager.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const transcript = (id: string) => repos.messages.list(id).map((m) => m.body);

  it('creates an agent and announces it', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    expect(agent).toMatchObject({ name: 'Pip', engine: 'claude', status: 'idle' });
    expect(events.at(-1)).toMatchObject({ type: 'agents-changed' });
  });

  it('never gives a name twice, archived agents and the majordomo’s included', async () => {
    const pip = await manager.create({ roomId, name: '  Pip ' });
    expect(pip.name).toBe('Pip');
    await manager.archive(pip.id);
    await expect(manager.create({ roomId, name: 'pIP' })).rejects.toThrow(
      'An agent has already been called "pIP", and names are never reused: pick another.',
    );
    await expect(manager.create({ roomId, name: 'MAJORDOMO' })).rejects.toThrow(/never reused/);
    expect(manager.nameTaken('Quillwort')).toBeNull();
    // Compared as rooms are (nameKey): spacing inside and the Unicode form don't count either.
    await manager.create({ roomId, name: 'Café Fern' });
    expect(manager.nameTaken(' café   fern ')).toMatch(/never reused/);
    // Blank is no name: it gets the app's next.
    expect((await manager.create({ roomId, name: '   ' })).name).toBe('Moss');
  });

  describe('names it picks', () => {
    let model: ReturnType<typeof fakeNameModel>;
    const managers: AgentManager[] = [];
    const named = (names: AgentManager['deps']['names'] = {}) => {
      const m = new AgentManager({
        repos,
        rooms: new RoomRegistry(repos.rooms),
        hub,
        engines: { claude: engine },
        loginStatus: () => login,
        names: { ask: model.ask, size: 3, ...names },
      });
      managers.push(m);
      return m;
    };
    /** As if every one of the app's own names had been given. */
    const useUpList = () => {
      for (const name of AGENT_NAMES)
        if (!repos.agents.list({ includeArchived: true }).some((a) => a.name === name))
          repos.agents.archive(repos.agents.create({ roomId, name, engine: 'claude' }).id);
    };

    beforeEach(() => {
      model = fakeNameModel();
    });

    afterEach(async () => {
      for (const m of managers.splice(0)) await m.shutdown();
    });

    it('takes the app’s own in order, then standby names, then makes more, never one taken', async () => {
      const m = named();
      expect((await m.create({ roomId })).name).toBe('Pip');
      await m.create({ roomId, name: 'Moss' });
      expect((await m.create({ roomId })).name).toBe('Fern');
      expect(model.asks).toEqual([]);
      useUpList();
      // None on standby yet: it waits for the model this once.
      expect((await m.create({ roomId })).name).toBe(madeUpName(0));
      await until(() => repos.namePool.list('plants').length === 3);
      // On standby, but given by hand meanwhile: passed over for the next.
      await m.create({ roomId, name: madeUpName(1) });
      expect((await m.create({ roomId })).name).toBe(madeUpName(2));
      expect(repos.namePool.list('plants')).not.toContain(madeUpName(1));
    });

    it('gives agents made at once different names, from standby or made up', async () => {
      const m = named();
      useUpList();
      const fresh = await Promise.all([m.create({ roomId }), m.create({ roomId }), m.create({ roomId })]);
      expect(new Set(fresh.map((a) => a.name)).size).toBe(3);
      await until(() => repos.namePool.list('plants').length === 3);
      const more = await Promise.all([m.create({ roomId }), m.create({ roomId }), m.create({ roomId })]);
      expect(new Set([...fresh, ...more].map((a) => a.name)).size).toBe(6);
    });

    it('fills standby names at startup and keeps them across a restart', async () => {
      named().warmNames();
      await until(() => repos.namePool.list('plants').length === 3);
      const waiting = repos.namePool.list('plants');
      const asked = model.asks.length;
      useUpList();
      const after = named({ ask: undefined });
      expect((await after.create({ roomId })).name).toBe(waiting[0]);
      expect(model.asks.length).toBe(asked);
    });

    it('says plainly when no name can be had, and keeps trying to make more', async () => {
      let online = false;
      model = fakeNameModel((count, call) => {
        if (!online) throw new Error('fetch failed');
        return [madeUpName(call * 10), madeUpName(call * 10 + 1), madeUpName(call * 10 + 2)].slice(0, count);
      });
      const m = named({ retryMs: { first: 20, max: 20 } });
      useUpList();
      const before = repos.agents.list({ includeArchived: true }).length;
      await expect(m.create({ roomId })).rejects.toThrow(
        "No name is free for a new agent: the app's own have all been used, none are on standby, and making more failed (fetch failed). Names are never reused, so it can’t be made yet. The app keeps trying to make more by itself: try again in a few minutes.",
      );
      expect(repos.agents.list({ includeArchived: true })).toHaveLength(before);
      online = true;
      await until(() => repos.namePool.list('plants').length === 3);
      expect((await m.create({ roomId })).name).toMatch(/^Made/);
    });

    it('makes the agent once the first names come, even if making the rest fails', async () => {
      model = fakeNameModel((_count, call) => {
        if (call > 0) throw new Error('fetch failed');
        return [madeUpName(0)];
      });
      const m = named({ retryMs: { first: 60_000, max: 60_000 } });
      useUpList();
      expect((await m.create({ roomId })).name).toBe(madeUpName(0));
    });

    it('without a model, says so once the app’s own and the standby ones run out', async () => {
      const m = named({ ask: undefined });
      useUpList();
      await expect(m.create({ roomId })).rejects.toThrow(
        /making more failed \(nothing is set up to make them up\)/,
      );
      // A name given by hand still works.
      expect((await m.create({ roomId, name: 'Quillwort' })).name).toBe('Quillwort');
    });
  });

  it('starts a session in the room folder and persists the chat', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(engine.started[0]).toMatchObject({ cwd: join(dir, 'repo') });
    expect(engine.started[0]?.systemPromptAppend).toContain('Pip');
    expect(engine.started[0]?.systemPromptAppend).toContain(
      'read the issue and its comments in Linear for anything newer',
    );
    expect(transcript(agent.id)).toEqual([
      { type: 'user', text: PROMPTS.hello },
      { type: 'assistant', text: 'pong' },
      { type: 'turn_end', result: 'success' },
    ]);
    expect(repos.agents.get(agent.id)?.sessionId).toMatch(/^fake-/);
    expect(repos.agents.get(agent.id)?.status).toBe('idle');
    // Partial text is neither stored nor sent to the UI, which shows the reply whole.
    expect(
      events.some((e) => e.type === 'agent-event' && e.event.kind === 'assistant_text' && e.event.partial),
    ).toBe(false);
  });

  it('tells an agent whose engine can’t read Linear that its issue comes with its task', async () => {
    const blind = new FakeEngine({ noLinear: true });
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: blind },
      loginStatus: () => login,
    });
    const agent = await m.create({ roomId, name: 'Pip' });
    await m.send(agent.id, PROMPTS.hello);
    await until(() => blind.started.length > 0);
    expect(blind.started[0]?.systemPromptAppend).toContain(
      "You can't open Linear: a task on an issue comes with the issue",
    );
    expect(blind.started[0]?.systemPromptAppend).not.toContain('in Linear for anything newer');
    await m.shutdown();
  });

  it('routes permission prompts to the UI and only a response approves', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.toolAllow);
    await until(() => events.some((e) => e.type === 'agent-event' && e.event.kind === 'permission_request'));
    const req = events.find((e) => e.type === 'agent-event' && e.event.kind === 'permission_request');
    const requestId =
      req?.type === 'agent-event' && req.event.kind === 'permission_request' ? req.event.requestId : '';
    // Nothing runs until the person answers.
    await new Promise((r) => setTimeout(r, 30));
    expect(transcript(agent.id).find((b) => b.type === 'tool')).not.toHaveProperty('ok');

    manager.respondPermission(requestId, { behavior: 'allow' });
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id).find((b) => b.type === 'tool')).toMatchObject({ tool: 'Bash', ok: true });
    expect(events).toContainEqual({
      type: 'permission-resolved',
      agentId: agent.id,
      requestId,
      outcome: 'allow',
    });
    expect(() => manager.respondPermission(requestId, { behavior: 'allow' })).toThrow(/no longer open/);
  });

  it('takes answers to an agent’s questions, never a bare allow', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.question);
    await until(() => manager.openPermissions(agent.id).length === 1);
    const [open] = manager.openPermissions(agent.id);
    expect(() => manager.respondPermission(open!.requestId, { behavior: 'allow' })).toThrow(
      /answer them, or skip/,
    );
    expect(() => manager.answerQuestion(open!.requestId, ['Postgres'])).toThrow(/one answer per question/);
    manager.answerQuestion(open!.requestId, ['SQLite', 'Tests']);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id)).toContainEqual({
      type: 'assistant',
      text: 'Told: {"Which database?":"SQLite","Which checks?":"Tests"}',
    });
    // The person answered in the app: no note says someone else did.
    expect(transcript(agent.id).some((b) => b.type === 'note')).toBe(false);

    await manager.send(agent.id, PROMPTS.toolAllow);
    await until(() => manager.openPermissions(agent.id).length === 1);
    expect(() => manager.answerQuestion(manager.openPermissions(agent.id)[0]!.requestId, ['x'])).toThrow(
      /not a question/,
    );
  });

  it('refuses to start agents when the login check failed', async () => {
    login = { ok: false, detail: 'Logged in with an API key' };
    const agent = await manager.create({ roomId, name: 'Pip' });
    await expect(manager.send(agent.id, 'hi')).rejects.toThrow(/API key/);
    expect(engine.started).toHaveLength(0);
    expect(transcript(agent.id)).toEqual([]);
  });

  it('interrupts a running turn', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.long);
    await until(() =>
      events.some(
        (e) => e.type === 'agent-event' && e.event.kind === 'status' && e.event.status === 'thinking',
      ),
    );
    await manager.interrupt(agent.id);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id).at(-1)).toEqual({ type: 'turn_end', result: 'interrupted' });
  });

  it('resumes the stored session after a stop, with a recap in case resuming fails', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    const sessionId = repos.agents.get(agent.id)?.sessionId;
    expect(sessionId).toBeTruthy();
    await manager.stop(agent.id);
    await until(() => repos.agents.get(agent.id)?.status === 'stopped');
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started).toHaveLength(2);
    expect(engine.started[1]?.resumeSessionId).toBe(sessionId);
    expect(engine.started[1]?.recapIfFresh).toContain('You: pong');
    expect(engine.started[1]?.systemPromptAppend).not.toContain('You: pong');
  });

  it('recaps the chat in the prompt of an agent an older version moved (no session, but a chat)', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    await manager.stop(agent.id);
    await until(() => repos.agents.get(agent.id)?.status === 'stopped');
    repos.db.prepare('UPDATE agents SET session_id = NULL WHERE id = ?').run(agent.id);
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started[1]?.resumeSessionId).toBeUndefined();
    expect(engine.started[1]?.systemPromptAppend).toContain('You: pong');
  });

  it('recaps the last eight things said before the new message, each cut at 1,500 characters, leaving out tools and notes', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    const add = (body: Parameters<Repos['messages']['add']>[1]) => repos.messages.add(agent.id, body);
    add({ type: 'user', text: 'too old to show' });
    add({ type: 'assistant', text: 'also too old' });
    add({ type: 'user', text: 'Look at the header.', from: 'Majordomo' });
    add({ type: 'tool', toolUseId: 't1', tool: 'Bash', input: { command: 'ls' }, startedAt: 1 });
    add({ type: 'assistant', text: 'x'.repeat(1600) });
    add({ type: 'note', text: 'The app did something.' });
    add({ type: 'user', text: 'Is it done?' });
    add({ type: 'assistant', text: 'Yes.' });
    add({ type: 'turn_end', result: 'success' });
    add({ type: 'user', text: 'One more.' });
    add({ type: 'assistant', text: 'Sure.' });
    add({ type: 'user', text: 'Thanks' });
    await manager.send(agent.id, PROMPTS.hello);
    const prompt = engine.started[0]?.systemPromptAppend ?? '';
    const recap = prompt.slice(prompt.indexOf('\n\nYour earlier conversation'));
    expect(recap).toBe(
      [
        "\n\nYour earlier conversation was in a session that can't be resumed here. This is how it ended:",
        'You: also too old',
        'Majordomo: Look at the header.',
        `You: ${'x'.repeat(1500)}…`,
        'The person: Is it done?',
        'You: Yes.',
        'The person: One more.',
        'You: Sure.',
        'The person: Thanks',
      ].join('\n\n'),
    );
  });

  it('keeps the tokens each turn used, for the Time tab', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.tokens);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    const now = Date.now();
    const report = repos.tokenUse.report(now - 60_000, now - 60_000);
    expect(report.today).toEqual({ input: 12, cacheRead: 5000, cacheWrite: 350, output: 43, compactions: 1 });
    expect(report.agents).toEqual([
      expect.objectContaining({ agentId: agent.id, name: 'Pip', role: 'worker', engine: 'claude' }),
    ]);
  });

  it('cancels open permission prompts when stopped', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.toolDeny);
    await until(() => events.some((e) => e.type === 'agent-event' && e.event.kind === 'permission_request'));
    await manager.stop(agent.id);
    expect(events.some((e) => e.type === 'permission-resolved' && e.outcome === 'cancelled')).toBe(true);
  });

  it('removes a room after stopping its agents', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await manager.removeRoom(roomId);
    expect(repos.rooms.list()).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it('archives an agent', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.archive(agent.id);
    expect(manager.list()).toEqual([]);
    await expect(manager.send(agent.id, 'hi')).rejects.toThrow(/no longer exists/);
  });

  it('queues turns past the engine cap and starts them as a slot frees', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => 1,
    });
    try {
      const a = await capped.create({ roomId, name: 'Pip' });
      const b = await capped.create({ roomId, name: 'Moss' });
      await capped.send(a.id, PROMPTS.long);
      await capped.send(b.id, 'Water the plants');
      // Moss waits: its message is in the chat, but nothing has started for it.
      expect(repos.agents.get(b.id)?.status).toBe('queued');
      expect(transcript(b.id)).toEqual([{ type: 'user', text: 'Water the plants' }]);
      expect(engine.started).toHaveLength(1);
      // A second message while queued goes with the first.
      await capped.send(b.id, 'and then?');
      await capped.interrupt(a.id);
      await until(() => transcript(b.id).some((m) => m.type === 'turn_end'));
      expect(engine.started).toHaveLength(2);
      expect(transcript(b.id)).toContainEqual({
        type: 'assistant',
        text: 'echo: Water the plants\n\nand then?',
      });
    } finally {
      await capped.shutdown();
    }
  });

  it('starts a new issue on a fresh session even after waiting for a slot, recapping only what came before', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => 1,
    });
    try {
      const a = await capped.create({ roomId, name: 'Pip' });
      const b = await capped.create({ roomId, name: 'Moss' });
      await capped.send(b.id, PROMPTS.hello);
      await until(() => transcript(b.id).some((m) => m.type === 'turn_end'));
      await capped.send(a.id, PROMPTS.long);
      await capped.send(b.id, 'Start QQ-2', {
        from: 'Majordomo',
        newIssue: 'QQ-2',
      });
      // Its old session ended as the task came, though the task waits.
      expect(repos.agents.get(b.id)?.sessionId).toBeNull();
      expect(repos.agents.get(b.id)?.status).toBe('queued');
      await capped.interrupt(a.id);
      await until(() => transcript(b.id).filter((m) => m.type === 'turn_end').length === 2);
      const fresh = engine.started.at(-1)!;
      expect(fresh.agentId).toBe(b.id);
      expect(fresh.resumeSessionId).toBeUndefined();
      expect(fresh.systemPromptAppend).toContain('This task is for QQ-2, another issue');
      expect(fresh.systemPromptAppend).toContain('You: pong');
      expect(fresh.systemPromptAppend).not.toContain('Start QQ-2');
    } finally {
      await capped.shutdown();
    }
  });

  it('recaps for the issue a fresh session really starts on, after a hand-off that failed', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));
    login = { ok: false, detail: 'logged out' };
    await expect(
      manager.send(agent.id, 'Start QQ-2', { from: 'Majordomo', newIssue: 'QQ-2' }),
    ).rejects.toThrow();
    login = { ok: true, detail: 'ok' };
    await manager.send(agent.id, 'Back to QQ-1', { from: 'Majordomo', newIssue: 'QQ-1' });
    const fresh = engine.started.at(-1)!;
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.systemPromptAppend).toContain('This task is for QQ-1');
    expect(fresh.systemPromptAppend).not.toContain('QQ-2');
  });

  it("won't archive an agent whose session is being reset for a task on another issue", async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));
    const handOff = manager.send(agent.id, 'Start QQ-2', { from: 'Majordomo', newIssue: 'QQ-2' });
    await expect(manager.archive(agent.id)).rejects.toThrow(/is working/);
    await handOff;
  });

  it('starts queued turns at once when the cap goes up, and stops nothing when it goes down', async () => {
    let cap = 1;
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => cap,
    });
    try {
      const a = await capped.create({ roomId, name: 'Pip' });
      const b = await capped.create({ roomId, name: 'Moss' });
      const c = await capped.create({ roomId, name: 'Fern' });
      await capped.send(a.id, PROMPTS.long);
      await capped.send(b.id, PROMPTS.long);
      expect(repos.agents.get(b.id)?.status).toBe('queued');
      cap = 2;
      capped.capChanged('claude');
      await until(() => engine.started.length === 2);
      expect(repos.agents.get(b.id)?.status).not.toBe('queued');
      // Down again: both keep working, and the next one waits.
      cap = 1;
      capped.capChanged('claude');
      await capped.send(c.id, PROMPTS.hello);
      expect(repos.agents.get(c.id)?.status).toBe('queued');
      expect(capped.isBusy(a.id) && capped.isBusy(b.id)).toBe(true);
      expect(engine.started).toHaveLength(2);
    } finally {
      await capped.shutdown();
    }
  });

  it('starts new agents in the permission mode set for them', async () => {
    const m2 = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      newAgentMode: () => 'acceptEdits',
    });
    try {
      expect((await m2.create({ roomId, name: 'Pip' })).permissionMode).toBe('acceptEdits');
    } finally {
      await m2.shutdown();
    }
  });

  it('drops a queued message when interrupted', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => 1,
    });
    try {
      const a = await capped.create({ roomId, name: 'Pip' });
      const b = await capped.create({ roomId, name: 'Moss' });
      await capped.send(a.id, PROMPTS.long);
      await capped.send(b.id, PROMPTS.hello);
      await capped.interrupt(b.id);
      expect(repos.agents.get(b.id)?.status).toBe('idle');
      expect(transcript(b.id).at(-1)).toEqual({ type: 'turn_end', result: 'interrupted' });
      await capped.interrupt(a.id);
      await until(() => transcript(a.id).some((m) => m.type === 'turn_end'));
      await new Promise((r) => setTimeout(r, 30));
      expect(engine.started).toHaveLength(1);
    } finally {
      await capped.shutdown();
    }
  });

  it('keeps each agent’s permission mode, and switches a live session', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    expect(agent.permissionMode).toBe('auto');
    expect(manager.ensureLead().permissionMode).toBe('auto');
    await manager.setPermissionMode(agent.id, 'plan');
    expect(repos.agents.get(agent.id)?.permissionMode).toBe('plan');
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started[0]?.permissionMode).toBe('plan');
    await manager.setPermissionMode(agent.id, 'acceptEdits');
    expect(engine.sessions[0]?.modes).toEqual(['acceptEdits']);
  });

  it('gives the person a heads-up, in the issue’s thread, for each Linear write the majordomo makes without asking', async () => {
    const url = 'https://linear.app/sample/issue/QQ-7/sample-widget';
    const thread = repos.threads.forIssue({ id: 'QQ-7', title: 'Sample widget', url });
    const L = 'mcp__claude_ai_Linear__';
    const script: FakeScript = {
      tools: [
        {
          name: `${L}save_comment`,
          args: { issueId: 'qq-7', body: 'Merged.' },
          result: { ok: true, summary: '{"id":"c1"}' },
        },
        {
          name: `${L}create_attachment_from_upload`,
          args: { issue: 'QQ-7', assetUrl: 'https://uploads.linear.app/sample', title: 'Screenshot' },
          result: { ok: true },
        },
        {
          name: `${L}save_comment`,
          args: { projectId: 'Sample project', body: 'Hi.' },
          result: { ok: true },
        },
        // A subagent of the majordomo's: allowed the same, so told the same.
        {
          name: `${L}save_comment`,
          args: { issueId: 'qq-7', body: 'From a subagent.' },
          result: { ok: true },
          bySubagent: true,
        },
        // An issue given by its UUID: no thread has that, so it's said plainly.
        {
          name: `${L}save_comment`,
          args: { issueId: '0b7e3c1a-5d2f-4c8e-9a61-2f4d8b0c7e15', body: 'Hi.' },
          result: { ok: true },
        },
        // Refused, or not one of those: no heads-up.
        {
          name: `${L}save_comment`,
          args: { issueId: 'QQ-7', body: 'No.' },
          result: { ok: false, summary: 'Denied' },
        },
        { name: `${L}save_issue`, args: { id: 'QQ-7', state: 'Done' }, result: { ok: true } },
        { name: `${L}delete_comment`, args: { id: 'c1' }, result: { ok: true } },
      ],
      say: 'Done.',
    };
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    try {
      await m.send(lead.id, `${FAKE_PROMPTS.script}${JSON.stringify(script)}`);
      await until(() => transcript(lead.id).some((b) => b.type === 'turn_end'));
    } finally {
      await m.shutdown();
    }
    const notes = repos.messages.list(lead.id).filter((m) => m.body.type === 'note');
    expect(notes.map((m) => m.body)).toEqual([
      {
        type: 'note',
        text: 'Heads-up: Majordomo commented on QQ-7 in Linear.',
        link: { url, label: 'Open in Linear' },
      },
      {
        type: 'note',
        text: 'Heads-up: Majordomo attached “Screenshot” to QQ-7 in Linear.',
        link: { url, label: 'Open in Linear' },
      },
      { type: 'note', text: 'Heads-up: Majordomo commented on project Sample project in Linear.' },
      {
        type: 'note',
        text: 'Heads-up: Majordomo commented on QQ-7 in Linear.',
        link: { url, label: 'Open in Linear' },
      },
      { type: 'note', text: 'Heads-up: Majordomo commented on an issue in Linear.' },
    ]);
    expect(notes.map((m) => repos.threadLinks.of(m.id).map((l) => [l.role, l.threadId]))).toEqual([
      [['in', thread.id]],
      [['in', thread.id]],
      [],
      [['in', thread.id]],
      [],
    ]);

    // An agent's never does: its writes are refused, and go through the majordomo.
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(
      agent.id,
      `${FAKE_PROMPTS.script}${JSON.stringify({ tools: [script.tools![0], script.tools![3]] })}`,
    );
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id).filter((b) => b.type === 'note')).toEqual([]);
  });

  it('gives the person a heads-up for each Harvest entry update the majordomo makes, with its hours before and after', async () => {
    const H = 'mcp__claude_ai_Harvest__';
    const script: FakeScript = {
      tools: [
        {
          name: `${H}list_time_entries`,
          args: {},
          result: { ok: true },
          response: listedEntries([
            harvestEntry(201, 1.5, '2026-01-09'),
            harvestEntry(202, 0.75, '2026-01-10'),
          ]),
        },
        {
          name: `${H}update_time_entry`,
          args: { id: 201, hours: 2 },
          result: { ok: true },
          response: updatedEntry(harvestEntry(201, 2, '2026-01-09')),
        },
        // A subagent's, moving the entry: told the same.
        {
          name: `${H}update_time_entry`,
          args: { id: 202, spent_at: '2026-01-12' },
          result: { ok: true },
          response: updatedEntry(harvestEntry(202, 0.75, '2026-01-12')),
          bySubagent: true,
        },
        // Not read in this session, and a result that can't be made out.
        {
          name: `${H}update_time_entry`,
          args: { id: 203, hours: 1 },
          result: { ok: true },
          response: [{ type: 'text', text: 'Updated.' }],
        },
        // Read, then given a field it doesn't know, with a result that can't be made out.
        {
          name: `${H}update_time_entry`,
          args: { id: 201, project_id: 9 },
          result: { ok: true },
          response: 'Updated.',
        },
        // Hours set by a start and end time.
        {
          name: `${H}update_time_entry`,
          args: { id: 202, started_time: '9:00am', ended_time: '10:30am' },
          result: { ok: true },
          response: updatedEntry({
            ...harvestEntry(202, 1.5, '2026-01-12'),
            started_time: '9:00am',
            ended_time: '10:30am',
          }),
        },
        // Refused (or failed), and a delete the person allowed: no heads-up.
        { name: `${H}update_time_entry`, args: { id: 201, hours: 9 }, result: { ok: false } },
        { name: `${H}delete_time_entry`, args: { id: 201 }, result: { ok: true } },
      ],
      say: 'Done.',
    };
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    try {
      await m.send(lead.id, `${FAKE_PROMPTS.script}${JSON.stringify(script)}`);
      await until(() => transcript(lead.id).some((b) => b.type === 'turn_end'));
    } finally {
      await m.shutdown();
    }
    expect(repos.messages.list(lead.id).flatMap((m) => (m.body.type === 'note' ? [m.body] : []))).toEqual([
      {
        type: 'note',
        text: 'Heads-up: Majordomo updated Harvest entry 201 “Sample widget” of 2026-01-09 from 1.5 h to 2 h.',
      },
      {
        type: 'note',
        text: 'Heads-up: Majordomo updated Harvest entry 202 “Sample widget”, still 0.75 h, and moved it from 2026-01-10 to 2026-01-12.',
      },
      {
        type: 'note',
        text: 'Heads-up: Majordomo updated Harvest entry 203 to 1 h (its hours before aren’t known).',
      },
      {
        type: 'note',
        text: 'Heads-up: Majordomo updated Harvest entry 201 “Sample widget” of 2026-01-09 (it had 2 h; its hours now aren’t known), and set its project.',
      },
      {
        type: 'note',
        text: 'Heads-up: Majordomo updated Harvest entry 202 “Sample widget” of 2026-01-12 from 0.75 h to 1.5 h, and set its start time and end time.',
      },
    ]);
  });

  describe('agents of a read-only engine', () => {
    let readOnly: FakeEngine;
    let fetched: string[];
    let fetchFails: string | undefined;
    let fetchGate: Promise<void> | undefined;
    let m2: AgentManager;

    beforeEach(() => {
      readOnly = new FakeEngine();
      fetched = [];
      fetchFails = undefined;
      fetchGate = undefined;
      m2 = new AgentManager({
        repos,
        rooms: new RoomRegistry(repos.rooms),
        hub,
        engines: { claude: engine, antigravity: readOnly },
        loginStatus: () => login,
        fetchRepo: async (repo) => {
          fetched.push(repo);
          await fetchGate;
          return fetchFails;
        },
      });
    });

    afterEach(() => m2.shutdown());

    it('are told they only read, and keep their one mode', async () => {
      const agent = await m2.create({ roomId, name: 'Pip', engine: 'antigravity' });
      await m2.send(agent.id, PROMPTS.hello);
      await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
      expect(readOnly.started[0]?.systemPromptAppend).toContain('You only read: files, git and the web.');
      await expect(m2.setPermissionMode(agent.id, 'auto')).rejects.toThrow(/Pip only reads/);
      expect(repos.agents.get(agent.id)?.permissionMode).toBe(agent.permissionMode);
    });

    it('get the room’s repo fetched before each turn, and hear when it couldn’t be', async () => {
      const agent = await m2.create({ roomId, name: 'Pip', engine: 'antigravity' });
      await m2.send(agent.id, PROMPTS.hello);
      await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
      expect(fetched).toEqual([join(dir, 'repo')]);
      fetchFails = 'no network';
      await m2.send(agent.id, 'again');
      await until(() => transcript(agent.id).filter((b) => b.type === 'turn_end').length === 2);
      expect(fetched).toHaveLength(2);
      const why = `Couldn't fetch ${join(dir, 'repo')} (no network), so its remote branches are as last fetched.`;
      expect(transcript(agent.id)).toContainEqual({ type: 'note', text: why });
      // The person's words are kept as they were; the agent hears of the failure after them.
      expect(transcript(agent.id)).toContainEqual({ type: 'user', text: 'again' });
      expect(transcript(agent.id)).toContainEqual({ type: 'assistant', text: `echo: again\n\n(${why})` });
    });

    it('get what’s sent during the fetch after the message that starts the turn', async () => {
      const agent = await m2.create({ roomId, name: 'Pip', engine: 'antigravity' });
      let release!: () => void;
      fetchGate = new Promise((r) => (release = r));
      const first = m2.send(agent.id, 'first');
      await until(() => fetched.length === 1);
      const second = m2.send(agent.id, 'second');
      release();
      await Promise.all([first, second]);
      await until(() => transcript(agent.id).filter((b) => b.type === 'assistant').length === 2);
      const said = transcript(agent.id).flatMap((b) => (b.type === 'assistant' ? [b.text] : []));
      expect(said).toEqual(['echo: first', 'echo: second']);
    });

    it('stop when interrupted during the fetch', async () => {
      const agent = await m2.create({ roomId, name: 'Pip', engine: 'antigravity' });
      let release!: () => void;
      fetchGate = new Promise((r) => (release = r));
      const first = m2.send(agent.id, PROMPTS.long);
      await until(() => fetched.length === 1);
      await m2.interrupt(agent.id);
      release();
      await first;
      await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
      expect(transcript(agent.id).find((b) => b.type === 'turn_end')).toMatchObject({
        result: 'interrupted',
      });
    });

    it('are the only ones the app fetches for, or tells they only read', async () => {
      const agent = await m2.create({ roomId, name: 'Moss' });
      await m2.send(agent.id, PROMPTS.hello);
      await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
      expect(fetched).toEqual([]);
      expect(engine.started[0]?.systemPromptAppend).not.toContain('You only read');
    });
  });

  it('keeps the old mode when the live session refuses a new one', async () => {
    const refusing = new FakeEngine({ refuseModes: ['auto'] });
    const rooms = new RoomRegistry(repos.rooms);
    const m2 = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: refusing },
      loginStatus: () => login,
    });
    try {
      const agent = await m2.create({ roomId, name: 'Wren' });
      await m2.setPermissionMode(agent.id, 'default');
      await m2.send(agent.id, PROMPTS.hello);
      await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
      await expect(m2.setPermissionMode(agent.id, 'auto')).rejects.toThrow(/refused the "auto" mode/);
      expect(repos.agents.get(agent.id)?.permissionMode).toBe('default');
    } finally {
      await m2.shutdown();
    }
  });

  it('marks calls auto mode blocked, and shows the engine’s notices as notes', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.blocked);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id)).toContainEqual(
      expect.objectContaining({ type: 'tool', ok: false, blocked: 'Force-push' }),
    );
    await manager.send(agent.id, FAKE_PROMPTS.fallback);
    await until(() => transcript(agent.id).filter((b) => b.type === 'turn_end').length === 2);
    expect(transcript(agent.id)).toContainEqual({
      type: 'note',
      text: expect.stringMatching(/"default" mode, not the "auto" mode/),
    });
    // A notice isn't an error: nothing goes to Needs-you as one.
    expect(transcript(agent.id).some((b) => b.type === 'error')).toBe(false);
  });

  it('lets the majordomo answer a worker’s tool prompt for the person, saying so in the chat', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.toolAllow);
    await until(() => manager.openPermissions().length === 1);
    const [open] = manager.openPermissions(agent.id);
    expect(open).toMatchObject({
      agentName: 'Pip',
      tool: 'Bash',
      reason: 'Creates a folder outside the task',
    });
    manager.answerPermissionForPerson(open!.requestId, true, 'Part of the task');
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id)).toContainEqual({
      type: 'note',
      text: 'Majordomo allowed Bash for you: Part of the task',
    });
    expect(transcript(agent.id)).toContainEqual(expect.objectContaining({ type: 'tool', ok: true }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'permission-resolved', outcome: 'allow' }));
    expect(manager.openPermissions()).toEqual([]);
  });

  it('never lets the majordomo approve a plan, nor its own prompt', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.planApproval);
    await until(() => manager.openPermissions().length === 1);
    const plan = manager.openPermissions()[0]!;
    expect(plan.plan).toBe(true);
    expect(() => manager.answerPermissionForPerson(plan.requestId, true)).toThrow(
      /only the person can approve a plan/,
    );
    expect(() => manager.answerPermissionForPerson(plan.requestId, false)).toThrow(/only the person/);
    expect(manager.openPermissions()).toHaveLength(1);
    // The person still can.
    manager.respondPermission(plan.requestId, { behavior: 'allow' });
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));

    expect(() => manager.answerPermissionForPerson('nope', true)).toThrow(/no longer open/);
  });

  it('leaves prompts the person must answer to them: their own rules, Linear and Harvest, agents set to ask', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.connector);
    await until(() => manager.openPermissions().length === 1);
    const connector = manager.openPermissions()[0]!;
    expect(() => manager.answerPermissionForPerson(connector.requestId, false)).toThrow(
      /Only the person can answer Pip's mcp__claude_ai_Linear__delete_comment: Linear and Harvest/,
    );
    manager.respondPermission(connector.requestId, { behavior: 'deny', message: 'no' });
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));

    await manager.setPermissionMode(agent.id, 'default');
    await manager.send(agent.id, PROMPTS.toolAllow);
    await until(() => manager.openPermissions().length === 1);
    const asking = manager.openPermissions()[0]!;
    expect(() => manager.answerPermissionForPerson(asking.requestId, true)).toThrow(/set to ask the person/);
    manager.respondPermission(asking.requestId, { behavior: 'allow' });
  });

  it('saves the mode a session moved to once the person approved its plan', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.setPermissionMode(agent.id, 'plan');
    await manager.send(agent.id, FAKE_PROMPTS.leavePlan);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(repos.agents.get(agent.id)?.permissionMode).toBe('default');
    expect(events.at(-1)).toMatchObject({ type: expect.any(String) });
    expect(
      events.some(
        (e) =>
          e.type === 'agents-changed' &&
          e.agents.some((a) => a.id === agent.id && a.permissionMode === 'default'),
      ),
    ).toBe(true);
  });

  it('frees the turn slot when a message can’t be sent', async () => {
    const failing = new FakeEngine({ failSends: true });
    const rooms = new RoomRegistry(repos.rooms);
    const m2 = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: failing },
      loginStatus: () => login,
      cap: () => 1,
    });
    try {
      const a = await m2.create({ roomId, name: 'Ash' });
      await expect(m2.send(a.id, PROMPTS.hello)).rejects.toThrow(/session has ended/);
      expect(m2.isBusy(a.id)).toBe(false);
      // The cap of 1 isn't held by it: the next agent starts instead of queueing.
      const b = await m2.create({ roomId, name: 'Elm' });
      await expect(m2.send(b.id, PROMPTS.hello)).rejects.toThrow(/session has ended/);
      expect(repos.agents.get(b.id)?.status).not.toBe('queued');
    } finally {
      await m2.shutdown();
    }
  });

  it('drops a prompt the engine stopped waiting on', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, FAKE_PROMPTS.cancelledPrompt);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(manager.openPermissions()).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'permission-resolved', outcome: 'cancelled' }),
    );
  });

  it('never lets the majordomo answer its own prompt', async () => {
    const rooms = new RoomRegistry(repos.rooms);
    const m2 = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    try {
      const lead = m2.ensureLead();
      await m2.send(lead.id, PROMPTS.toolAllow);
      await until(() => m2.openPermissions(lead.id).length === 1);
      const own = m2.openPermissions(lead.id)[0]!;
      expect(() => m2.answerPermissionForPerson(own.requestId, true)).toThrow(/your own/);
    } finally {
      await m2.shutdown();
    }
  });

  it('hands the session to the terminal and back', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));
    const { cwd } = await manager.enterTerminal(agent.id);
    expect(cwd).toBe(join(dir, 'repo'));
    expect(repos.agents.get(agent.id)?.status).toBe('stopped');
    await expect(manager.send(agent.id, 'hi')).rejects.toThrow(/open in the terminal/);
    manager.leaveTerminal(agent.id);
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started).toHaveLength(2);
    expect(engine.started[1]?.resumeSessionId).toBe(repos.agents.get(agent.id)?.sessionId);
  });

  it('keeps one majordomo, outside any room and outside the cap', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => 1,
      leadDir: join(dir, 'majordomo'),
    });
    try {
      const lead = capped.ensureLead();
      expect(capped.ensureLead().id).toBe(lead.id);
      expect(lead).toMatchObject({ role: 'lead', roomId: null, name: 'Majordomo' });
      const pip = await capped.create({ roomId, name: 'Pip' });
      await capped.send(pip.id, PROMPTS.long);
      // The cap is full, but the majordomo still answers straight away.
      await capped.send(lead.id, PROMPTS.hello);
      expect(repos.agents.get(lead.id)?.status).not.toBe('queued');
      expect(engine.started.at(-1)).toMatchObject({ cwd: join(dir, 'majordomo') });
      expect(engine.started.at(-1)?.systemPromptAppend).toContain('majordomo');
      await expect(capped.archive(lead.id)).rejects.toThrow(/stays/);
      await capped.interrupt(pip.id);
    } finally {
      await capped.shutdown();
    }
  });

  it("queues every message to the majordomo while it's mid-reply; each then gets its own reply", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    const users = () => repos.messages.list(lead.id).filter((x) => x.body.type === 'user');
    const turnEnds = () => repos.messages.list(lead.id).filter((x) => x.body.type === 'turn_end').length;
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');

    let delivered = false;
    const report = m.send(lead.id, 'Pip finished.', { from: 'Pip' }).then(() => (delivered = true));
    // The person's message waits too, but their send returns as soon as it's queued.
    await m.send(lead.id, 'Also this.');
    await m.send(lead.id, 'Never mind this one.');
    await new Promise((r) => setTimeout(r, 30));
    expect(delivered).toBe(false);
    expect(users()).toHaveLength(1);
    expect(m.queued(lead.id).map((q) => [q.text, q.from])).toEqual([
      ['Pip finished.', 'Pip'],
      ['Also this.', null],
      ['Never mind this one.', null],
    ]);
    // Taken back: only the person's own.
    const mine = m.queued(lead.id)[2]!;
    expect(m.unqueue(lead.id, mine.id)).toBe('Never mind this one.');
    expect(() => m.unqueue(lead.id, m.queued(lead.id)[0]!.id)).toThrow(/isn’t yours/);
    // Ctrl+Enter: the reply under way stops, and this one goes first.
    await m.send(lead.id, 'Right now.', { now: true });
    await report;
    await until(() => turnEnds() >= 4 && m.queued(lead.id).length === 0);
    const order = repos.messages
      .list(lead.id)
      .filter((x) => x.body.type === 'turn_end' || (x.body.type === 'user' && x.body.text !== PROMPTS.long))
      .map((x) => (x.body.type === 'user' ? x.body.text : 'end'));
    // The long reply ended (stopped), then each in order, each with a reply of its own.
    expect(order).toEqual(['end', 'Right now.', 'end', 'Pip finished.', 'end', 'Also this.', 'end']);
    expect(repos.messages.list(lead.id).find((x) => x.body.type === 'turn_end')?.body).toMatchObject({
      result: 'interrupted',
    });
    const alsoMsg = users().find((x) => x.body.type === 'user' && x.body.text === 'Also this.')!;
    expect(alsoMsg.body).toMatchObject({ queuedAt: expect.any(Number) });
    await m.shutdown();
  });

  it('gives reports that wait together one reply, never ahead of the person’s message before them', async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    const delivered: string[] = [];
    const report = (text: string, from: string) =>
      m.send(lead.id, text, { from, fromAgentIds: [], onDeliver: () => delivered.push(text) });
    const sent = [report('Pip finished.', 'Pip'), report('A slot is free.', 'Two Maggots Estate')];
    await m.send(lead.id, 'Then this.');
    sent.push(report('Moss finished.', 'Moss'));
    await m.interrupt(lead.id);
    await Promise.all(sent);
    await until(() => transcript(lead.id).filter((b) => b.type === 'turn_end').length === 4);
    const order = repos.messages
      .list(lead.id)
      .filter((x) => x.body.type === 'turn_end' || (x.body.type === 'user' && x.body.text !== PROMPTS.long))
      .map((x) => (x.body.type === 'user' ? x.body.text : 'end'));
    // Each its own card; the two before the person's message share a reply, the one after has its own.
    expect(order).toEqual([
      'end',
      'Pip finished.',
      'A slot is free.',
      'end',
      'Then this.',
      'end',
      'Moss finished.',
      'end',
    ]);
    expect(delivered).toEqual(['Pip finished.', 'A slot is free.', 'Moss finished.']);
    // The engine got them as one message.
    expect(transcript(lead.id)).toContainEqual({
      type: 'assistant',
      text: 'echo: Pip finished.\n\n---\n\nA slot is free.',
    });
    await m.shutdown();
  });

  it('starts the majordomo on a fresh session told what’s under way, keeping the chat', async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    m.setLeadBriefing(() => '\n\nUnder way: GRN-42 with Pip.');
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    await expect(m.freshLeadSession(lead.id)).rejects.toThrow(/is replying/);
    await m.interrupt(lead.id);
    await until(() => repos.agents.get(lead.id)?.status === 'idle');
    const before = repos.messages.list(lead.id).length;

    await m.freshLeadSession(lead.id);
    expect(repos.agents.get(lead.id)?.sessionId).toBeNull();
    expect(repos.messages.list(lead.id)).toHaveLength(before + 1);
    expect(transcript(lead.id).at(-1)).toMatchObject({ type: 'note', text: /fresh session/ });
    await m.send(lead.id, PROMPTS.hello);
    await until(() => transcript(lead.id).some((b) => b.type === 'assistant' && b.text === 'pong'));
    expect(engine.started).toHaveLength(2);
    expect(engine.started[1]?.resumeSessionId).toBeUndefined();
    expect(engine.started[1]?.systemPromptAppend).toContain('Under way: GRN-42 with Pip.');
    // Not the chat: that's what it leaves behind.
    expect(engine.started[1]?.systemPromptAppend).not.toContain('This is how it ended');
    // A report sent while the old session stops waits for the new one.
    await until(() => repos.agents.get(lead.id)?.status === 'idle');
    const fresh = m.freshLeadSession(lead.id);
    const report = m.send(lead.id, 'Pip finished.', { from: 'Pip' });
    await fresh;
    await report;
    expect(engine.started).toHaveLength(3);
    expect(engine.started[2]?.resumeSessionId).toBeUndefined();
    await until(() =>
      transcript(lead.id).some((b) => b.type === 'assistant' && b.text === 'echo: Pip finished.'),
    );
    const worker = await m.create({ roomId, name: 'Pip' });
    await expect(m.freshLeadSession(worker.id)).rejects.toThrow(/Only the majordomo/);
    await m.shutdown();
  });

  it('runs the majordomo on the model and effort set, switching mid-session from its next turn', async () => {
    let config: { model?: string; effort?: EffortLevel } = { model: 'sonnet', effort: 'high' };
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
      leadConfig: () => config,
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.hello);
    await until(() => repos.agents.get(lead.id)?.status === 'idle');
    expect(engine.started[0]).toMatchObject({ model: 'sonnet', effort: 'high' });
    await m.send(lead.id, PROMPTS.hello);
    expect(engine.sessions[0]!.configured).toEqual([]);
    await until(() => repos.agents.get(lead.id)?.status === 'idle');
    // Back to the defaults: nothing set.
    config = {};
    await m.send(lead.id, PROMPTS.hello);
    expect(engine.sessions[0]!.configured).toEqual([{}]);
    expect(engine.started).toHaveLength(1);
    await m.shutdown();
  });

  it('keeps two quick Ctrl+Enter messages in the order they were sent', async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    await m.send(lead.id, 'Later.');
    await Promise.all([m.send(lead.id, 'First.', { now: true }), m.send(lead.id, 'Second.', { now: true })]);
    const texts = () =>
      repos.messages
        .list(lead.id)
        .flatMap((x) => (x.body.type === 'user' && x.body.text !== PROMPTS.long ? [x.body.text] : []));
    await until(() => texts().length === 3 && m.queued(lead.id).length === 0, 5000);
    expect(texts()).toEqual(['First.', 'Second.', 'Later.']);
    await m.shutdown();
  });

  it("a queued message counts as on its way until it's in the chat, with no gap as its reply starts", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    await m.send(lead.id, 'Next.');
    const { queuedAt } = m.queued(lead.id)[0]!;
    let released: number[] | undefined;
    let saved: number[] | undefined;
    hub.subscribe((e) => {
      if (e.type === 'queue-changed') queueMicrotask(() => (released ??= m.unsavedSince()));
      if (e.type === 'message' && e.message.body.type === 'user') saved = m.unsavedSince();
    });
    expect(m.unsavedSince()).toEqual([queuedAt]);
    await m.interrupt(lead.id);
    await until(() => saved !== undefined);
    expect([released, saved]).toEqual([[queuedAt], []]);
    await m.shutdown();
  });

  it("keeps the person's queued words in the chat if the app closes first", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    await m.send(lead.id, 'Do this next.');
    const thread = repos.threads.create({ title: 'Shipping', roomId: null });
    const d = repos.asks.add(lead.id, thread.id, { kind: 'question', question: 'Ship?' });
    await m.send(lead.id, 'Ship it.', { answering: d.id });
    await m.shutdown();
    const notes = repos.messages.list(lead.id).flatMap((x) => (x.body.type === 'note' ? [x.body] : []));
    expect(notes).toContainEqual({
      type: 'note',
      text: 'Do this next.',
      unsent: { reason: 'the app closed while it was queued' },
    });
    // An answer to an ask keeps its link, for the ask's form to put back in its box.
    expect(notes).toContainEqual({
      type: 'note',
      text: 'Ship it.',
      unsent: { reason: 'the app closed while it was queued' },
    });
    const answers = repos.threadLinks.forAsk(d.id).filter((l) => l.role === 'answers');
    expect(answers.map((l) => repos.messages.get(l.messageId)?.body)).toMatchObject([{ text: 'Ship it.' }]);
  });

  it("keeps the person's queued words as a note they never went after a crash, once, its answer still the ask's", async () => {
    const make = () =>
      new AgentManager({
        repos,
        rooms: new RoomRegistry(repos.rooms),
        hub,
        engines: { claude: engine },
        loginStatus: () => login,
        leadDir: join(dir, 'majordomo'),
      });
    const m = make();
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    const thread = repos.threads.create({ title: 'Shipping', roomId: null });
    const d = repos.asks.add(lead.id, thread.id, { kind: 'question', question: 'Ship?' });
    await m.send(lead.id, 'Ship it.', { answering: d.id });
    await m.send(lead.id, 'Then the gate.', { inThread: thread.id });
    await m.send(lead.id, 'Never mind that.');
    m.unqueue(lead.id, m.queued(lead.id).at(-1)!.id);

    // The app crashed: no shutdown. It starts again over what it saved.
    const notes = () =>
      repos.messages.list(lead.id).flatMap((x) => (x.body.type === 'note' && x.body.unsent ? [x] : []));
    const after = make();
    after.recover();
    expect(notes().map((x) => x.body)).toEqual([
      { type: 'note', text: 'Ship it.', unsent: { reason: 'the app closed while it was queued' } },
      { type: 'note', text: 'Then the gate.', unsent: { reason: 'the app closed while it was queued' } },
    ]);
    expect(repos.threadLinks.forAsk(d.id).map((l) => [l.messageId, l.role])).toEqual([
      [notes()[0]!.id, 'answers'],
    ]);
    expect(repos.threadLinks.of(notes()[1]!.id)).toMatchObject([{ role: 'in', threadId: thread.id }]);
    after.recover();
    expect(notes()).toHaveLength(2);
    await m.shutdown();
    await after.shutdown();
  });

  it('drops a removed room’s crew thread and its asks from the person’s queued words, so a crash after can’t stop the app starting', async () => {
    const make = () =>
      new AgentManager({
        repos,
        rooms: new RoomRegistry(repos.rooms),
        hub,
        engines: { claude: engine },
        loginStatus: () => login,
        leadDir: join(dir, 'majordomo'),
      });
    const m = make();
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    const crew = repos.threads.forCrew(roomId);
    const d = repos.asks.add(lead.id, crew.id, { kind: 'question', question: 'Merge?' });
    await m.send(lead.id, 'Merge it.', { answering: d.id, preface: `The person's answer to ${d.id}:` });
    await m.send(lead.id, 'And tell the crew.', { inThread: crew.id, preface: `The person, in ${crew.id}:` });
    await m.removeRoom(roomId);
    expect(m.queued(lead.id)).toEqual([
      expect.not.objectContaining({ answering: expect.anything() }),
      expect.not.objectContaining({ inThread: expect.anything() }),
    ]);
    // The app crashed: no shutdown.
    const notes = () =>
      repos.messages.list(lead.id).flatMap((x) => (x.body.type === 'note' && x.body.unsent ? [x] : []));
    const after = make();
    after.recover();
    expect(notes().map((x) => x.body.type === 'note' && x.body.text)).toEqual([
      'Merge it.',
      'And tell the crew.',
    ]);
    expect(notes().flatMap((x) => repos.threadLinks.of(x.id))).toEqual([]);
    expect(repos.settings.get('majordomo.queuedUnsaved')).toEqual([]);
    after.recover();
    expect(notes()).toHaveLength(2);

    // Had it not crashed, they'd go as words written in its chat do: under no preface naming what's gone.
    const session = engine.sessions.at(-1)!;
    const sent = vi.spyOn(session, 'send');
    session.finishLong();
    const out = () => sent.mock.calls.map(([text]) => text).join('\n');
    await until(() => out().includes('Merge it.') && out().includes('And tell the crew.'));
    expect(out()).not.toContain(d.id);
    expect(out()).not.toContain(crew.id);
    sent.mockRestore();
    await m.shutdown();
    await after.shutdown();
  });

  it('starts over saved queued words naming a thread or ask that’s gone, noting them in no thread', () => {
    repos.settings.set('majordomo.queuedUnsaved', [
      { text: 'Into the gone one.', queuedAt: 1, inThread: 'gone-thread' },
      { text: 'Answering the gone one.', queuedAt: 2, answering: 'gone-ask' },
    ]);
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    // Noted as any other, not as one that failed.
    const warn = vi.spyOn(console, 'warn');
    try {
      m.recover();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    const notes = repos.messages.list(lead.id).filter((x) => x.body.type === 'note' && x.body.unsent);
    expect(notes.map((x) => x.body.type === 'note' && x.body.text)).toEqual([
      'Into the gone one.',
      'Answering the gone one.',
    ]);
    expect(notes.flatMap((x) => repos.threadLinks.of(x.id))).toEqual([]);
    expect(repos.settings.get('majordomo.queuedUnsaved')).toEqual([]);
  });

  it('starts even when a saved queued message can’t be noted, and keeps it to note, once, on the next start', async () => {
    const crew = repos.threads.forCrew(roomId);
    repos.settings.set('majordomo.queuedUnsaved', [
      { text: 'This one fails.', queuedAt: 1 },
      { text: 'This one fails half way.', queuedAt: 2, inThread: crew.id },
      { text: 'This one goes.', queuedAt: 3 },
    ]);
    const make = () =>
      new AgentManager({
        repos,
        rooms: new RoomRegistry(repos.rooms),
        hub,
        engines: { claude: engine },
        loginStatus: () => login,
        leadDir: join(dir, 'majordomo'),
      });
    const m = make();
    const lead = m.ensureLead();
    // A transient failure each: the first before it's saved, the second after (its link).
    const adds = vi.spyOn(repos.messages, 'add').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    const links = vi.spyOn(repos.threadLinks, 'add').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => m.recover()).not.toThrow();
    } finally {
      warn.mockRestore();
      adds.mockRestore();
      links.mockRestore();
    }
    const texts = () =>
      repos.messages
        .list(lead.id)
        .flatMap((x) => (x.body.type === 'note' && x.body.unsent ? [x.body.text] : []));
    // The half-way one isn't left saved without its link.
    expect(texts()).toEqual(['This one goes.']);
    const failed = [
      { text: 'This one fails.', queuedAt: 1 },
      { text: 'This one fails half way.', queuedAt: 2, inThread: crew.id },
    ];
    expect(repos.settings.get('majordomo.queuedUnsaved')).toEqual(failed);
    // The person's words queued meanwhile don't push them out.
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    await m.send(lead.id, 'Meanwhile.');
    expect(repos.settings.get('majordomo.queuedUnsaved')).toEqual([
      ...failed,
      expect.objectContaining({ text: 'Meanwhile.' }),
    ]);
    await m.shutdown();

    // The next start notes each once, in its thread.
    const after = make();
    after.recover();
    expect(texts()).toEqual(['This one goes.', 'Meanwhile.', 'This one fails.', 'This one fails half way.']);
    const half = repos.messages
      .list(lead.id)
      .find((x) => x.body.type === 'note' && x.body.text === 'This one fails half way.');
    expect(repos.threadLinks.of(half!.id)).toEqual([expect.objectContaining({ threadId: crew.id })]);
    expect(repos.settings.get('majordomo.queuedUnsaved')).toEqual([]);
    after.recover();
    expect(texts()).toHaveLength(4);
    await after.shutdown();
  });

  it('turns the person’s saved words into one note that they never went, when sending them fails', async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    const neverWent: string[] = [];
    m.setThreads({
      neverWent: (id) => neverWent.push(id),
      roomRemoved: () => {},
      majordomoWrote: () => {},
    });
    const thread = repos.threads.create({ title: 'Shipping', roomId: null });
    const d = repos.asks.add(lead.id, thread.id, { kind: 'question', question: 'Ship?' });
    await m.send(lead.id, 'Ship it.', { answering: d.id });
    // A report queued with it: what it would raise needs the majordomo to have had it.
    const delivered: string[] = [];
    void m
      .send(lead.id, 'Plans are in.', { from: 'Pip', onDeliver: (x) => delivered.push(x.id) })
      .catch(() => {});
    // The session ends while it waits: it's saved as it goes, then the send fails.
    (engine.sessions.at(-1) as unknown as { failSends: boolean }).failSends = true;
    await m.interrupt(lead.id);
    await until(() => repos.messages.list(lead.id).some((x) => x.body.type === 'note'));
    await new Promise((r) => setTimeout(r, 20));
    const bodies = repos.messages.list(lead.id).map((x) => x.body);
    expect(bodies.filter((b) => (b.type === 'user' || b.type === 'note') && b.text === 'Ship it.')).toEqual([
      {
        type: 'note',
        text: 'Ship it.',
        unsent: { reason: "couldn't send it: This session has ended" },
      },
    ]);
    const saved = repos.messages.list(lead.id).find((x) => x.body.type === 'note')!;
    expect(saved.role).toBe(roleForBody(saved.body));
    // Handed back, so whatever it settled opens again; its answer stays linked for the form.
    expect(neverWent).toEqual([saved.id]);
    expect(repos.threadLinks.forAsk(d.id).map((l) => [l.messageId, l.role])).toEqual([[saved.id, 'answers']]);
    expect(delivered).toEqual([]);
    await m.shutdown();
  });

  it("a session that can't start frees its turn once: the next message doesn't lose its own", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    let fail!: (err: Error) => void;
    const starts = vi.spyOn(engine, 'start');
    starts.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const first = m.send(lead.id, 'One.').catch((err: Error) => err.message);
    await until(() => starts.mock.calls.length === 1);
    starts.mockImplementationOnce(() => new Promise(() => {})); // The second's is slow.
    await m.send(lead.id, 'Two.');
    await m.send(lead.id, 'Three.');
    fail(new Error('No luck.'));
    expect(await first).toBe('No luck.');
    await until(() => starts.mock.calls.length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(m.queued(lead.id).map((q) => q.text)).toEqual(['Three.']);
    expect(m.unsavedSince()).toHaveLength(2);
  });

  it("doesn't strand held messages when the majordomo's session can't start", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => ({ ok: false, detail: 'Not logged in.' }),
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    // The first takes the turn and fails to start; the second waits behind it.
    const first = m.send(lead.id, 'Plans are in.', { from: 'Pip' }).catch((err: Error) => err);
    const second = m
      .send(lead.id, 'Log this time.', { from: 'Two Maggots Estate' })
      .catch((err: Error) => err);
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toBeInstanceOf(Error);
    await m.shutdown();
  });

  it("drops the majordomo's held messages when the app closes", async () => {
    const m = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      leadDir: join(dir, 'majordomo'),
    });
    const lead = m.ensureLead();
    await m.send(lead.id, PROMPTS.long);
    await until(() => repos.agents.get(lead.id)?.status === 'thinking');
    const report = m.send(lead.id, 'Pip finished.', { from: 'Pip' }).catch((err: Error) => err);
    await m.shutdown();
    expect(await report).toMatchObject({ message: expect.stringMatching(/closing/) });
  });

  it('won’t archive an agent mid-turn', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.long);
    await expect(manager.archive(agent.id)).rejects.toThrow(/is working/);
    await manager.interrupt(agent.id);
  });

  it('won’t remove a room while one of its agents is in the terminal', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.enterTerminal(agent.id);
    await expect(manager.removeRoom(roomId)).rejects.toThrow(/terminal first/);
    manager.leaveTerminal(agent.id);
    await manager.removeRoom(roomId);
  });

  it('counts a steering message that runs as its own turn toward the cap', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      cap: () => 1,
    });
    try {
      const a = await capped.create({ roomId, name: 'Pip' });
      const b = await capped.create({ roomId, name: 'Moss' });
      await capped.send(a.id, PROMPTS.hello);
      // Sent mid-turn; the fake engine runs it as a second turn after the first ends.
      await capped.send(a.id, PROMPTS.long);
      await until(() => transcript(a.id).some((m) => m.type === 'turn_end'));
      await until(() => repos.agents.get(a.id)?.status === 'thinking');
      expect(capped.isBusy(a.id)).toBe(true);
      await capped.send(b.id, PROMPTS.hello);
      expect(repos.agents.get(b.id)?.status).toBe('queued');
      await capped.interrupt(a.id);
      await until(() => transcript(b.id).some((m) => m.type === 'turn_end'));
    } finally {
      await capped.shutdown();
    }
  });

  it('gives the session back to chat if handing it to the terminal fails', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));
    const session = engine.sessions[0];
    if (!session) throw new Error('no session');
    const realStop = session.stop.bind(session);
    session.stop = async () => {
      throw new Error('stop failed');
    };
    await expect(manager.enterTerminal(agent.id)).rejects.toThrow(/stop failed/);
    await expect(manager.send(agent.id, PROMPTS.hello)).resolves.toBeUndefined();
    session.stop = realStop;
  });

  describe('servers it leaves running in the background', () => {
    /** Starts the work, then finds which of it listens on a port, as the checks after it starts do. */
    const startWork = async (prompt: string, servers: string[]) => {
      const agent = await manager.create({ roomId, name: 'Pip' });
      await manager.send(agent.id, prompt);
      await until(() => manager.get(agent.id)?.status === 'waiting_background');
      const session = engine.sessions.at(-1)!;
      for (const id of servers) session.servers.set(id, 0);
      await manager.checkServing(agent.id);
      return { agent, session };
    };

    it('aren’t waited on: a server alone leaves it idle, so it can be archived', async () => {
      const { agent } = await startWork(FAKE_PROMPTS.server, [FAKE_SERVER.id]);
      expect(manager.get(agent.id)?.status).toBe('idle');
      expect(manager.isWaiting(agent.id)).toBe(false);
      expect(manager.isServer(agent.id, FAKE_SERVER.id)).toBe(true);
      // Still listed: it runs, and can be stopped.
      expect(manager.backgroundTasks(agent.id)).toEqual([FAKE_SERVER]);
      expect(manager.awaitedBackground(agent.id)).toEqual([]);
      await expect(manager.archive(agent.id)).resolves.toBeUndefined();
    });

    it('other work beside a server is still waited on', async () => {
      const { agent, session } = await startWork(FAKE_PROMPTS.serverAndReviewer, [FAKE_SERVER.id]);
      expect(manager.get(agent.id)?.status).toBe('waiting_background');
      expect(manager.awaitedBackground(agent.id)).toEqual([FAKE_REVIEWER]);
      await expect(manager.archive(agent.id)).rejects.toThrow(/\(Review the change\)/);
      session.finishBackground({ wake: false });
      await until(() => manager.get(agent.id)?.status === 'idle');
      expect(manager.endedBackground(agent.id)).toEqual(['No problems found']);
    });

    it('a server stopping isn’t work that ended, nor awaited while it leaves the list', async () => {
      const { agent } = await startWork(FAKE_PROMPTS.server, [FAKE_SERVER.id]);
      const statuses: string[] = [];
      hub.subscribe((e) => {
        if (e.type === 'agent-event' && e.agentId === agent.id && e.event.kind === 'status')
          statuses.push(e.event.status);
      });
      await manager.stopBackground(agent.id);
      expect(statuses).not.toContain('waiting_background');
      await until(() => manager.backgroundTasks(agent.id).length === 0);
      expect(manager.endedBackground(agent.id)).toEqual([]);
      expect(manager.isServer(agent.id, FAKE_SERVER.id)).toBe(false);
    });

    it('a failed scan finds nothing, and the work is still waited on', async () => {
      const agent = await manager.create({ roomId, name: 'Pip' });
      await manager.send(agent.id, FAKE_PROMPTS.server);
      await until(() => manager.get(agent.id)?.status === 'waiting_background');
      const session = engine.sessions.at(-1)!;
      session.servers.set(FAKE_SERVER.id, 0);
      session.servingFails = true;
      await expect(manager.checkServing(agent.id)).resolves.toBeUndefined();
      expect(manager.get(agent.id)?.status).toBe('waiting_background');
      // The next check sees it.
      session.servingFails = false;
      await manager.checkServing(agent.id);
      expect(manager.get(agent.id)?.status).toBe('idle');
    });

    it('checks new commands as they start, without being asked', async () => {
      const agent = await manager.create({ roomId, name: 'Pip' });
      await manager.send(agent.id, PROMPTS.hello);
      await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));
      engine.sessions.at(-1)!.servers.set(FAKE_SERVER.id, 0);
      await manager.send(agent.id, FAKE_PROMPTS.server);
      // The first check runs as the command is listed.
      await until(() => manager.isServer(agent.id, FAKE_SERVER.id));
      await until(() => manager.get(agent.id)?.status === 'idle');
    });
  });
});
