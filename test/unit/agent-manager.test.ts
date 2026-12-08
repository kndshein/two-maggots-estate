import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import type { LoginStatus } from '../../src/core/engines/types';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { AppEvent } from '../../src/shared/ipc';
import { FakeEngine } from '../fakes/fake-engine';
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

  it('starts a session in the room folder and persists the chat', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(engine.started[0]).toMatchObject({ cwd: join(dir, 'repo') });
    expect(engine.started[0]?.systemPromptAppend).toContain('Pip');
    expect(transcript(agent.id)).toEqual([
      { type: 'user', text: PROMPTS.hello },
      { type: 'assistant', text: 'pong' },
      { type: 'turn_end', result: 'success' },
    ]);
    expect(repos.agents.get(agent.id)?.sessionId).toMatch(/^fake-/);
    expect(repos.agents.get(agent.id)?.status).toBe('idle');
    // Partial text reaches the UI but isn't stored.
    expect(
      events.some((e) => e.type === 'agent-event' && e.event.kind === 'assistant_text' && e.event.partial),
    ).toBe(true);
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
    await until(() => events.some((e) => e.type === 'agent-event' && e.event.kind === 'assistant_text'));
    await manager.interrupt(agent.id);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id).at(-1)).toEqual({ type: 'turn_end', result: 'interrupted' });
  });

  it('resumes the stored session after a stop', async () => {
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => repos.agents.get(agent.id)?.sessionId != null);
    const sessionId = repos.agents.get(agent.id)?.sessionId;
    await manager.stop(agent.id);
    await until(() => repos.agents.get(agent.id)?.status === 'stopped');
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started).toHaveLength(2);
    expect(engine.started[1]?.resumeSessionId).toBe(sessionId);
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
      concurrency: () => 1,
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

  it('drops a queued message when interrupted', async () => {
    const capped = new AgentManager({
      repos,
      rooms: new RoomRegistry(repos.rooms),
      hub,
      engines: { claude: engine },
      loginStatus: () => login,
      concurrency: () => 1,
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
    expect(agent.permissionMode).toBe('default');
    await manager.setPermissionMode(agent.id, 'plan');
    expect(repos.agents.get(agent.id)?.permissionMode).toBe('plan');
    await manager.send(agent.id, PROMPTS.hello);
    expect(engine.started[0]?.permissionMode).toBe('plan');
    await manager.setPermissionMode(agent.id, 'acceptEdits');
    expect(engine.sessions[0]?.modes).toEqual(['acceptEdits']);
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
      concurrency: () => 1,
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
      await expect(capped.move(lead.id, roomId)).rejects.toThrow(/isn’t in a room/);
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
    await m.shutdown();
    expect(repos.messages.list(lead.id).map((x) => x.body)).toContainEqual(
      expect.objectContaining({ type: 'note', text: expect.stringMatching(/Not sent .*Do this next\./) }),
    );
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

  it('moves an agent to another room, with a fresh session and a recap', async () => {
    mkdirSync(join(dir, 'garden'));
    const garden = new RoomRegistry(repos.rooms).createWorkspaceRoom({
      path: join(dir, 'garden'),
      name: 'Garden',
    });
    const agent = await manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await until(() => transcript(agent.id).some((m) => m.type === 'turn_end'));

    await manager.send(agent.id, PROMPTS.long);
    await expect(manager.move(agent.id, garden.id)).rejects.toThrow(/is working/);
    await manager.interrupt(agent.id);
    await until(() => transcript(agent.id).filter((m) => m.type === 'turn_end').length === 2);

    const moved = await manager.move(agent.id, garden.id);
    expect(moved).toMatchObject({ roomId: garden.id, sessionId: null });
    expect(transcript(agent.id).at(-1)).toMatchObject({
      type: 'note',
      text: expect.stringContaining('Garden'),
    });
    await manager.send(agent.id, 'hi again');
    const started = engine.started.at(-1);
    expect(started).toMatchObject({ cwd: join(dir, 'garden'), resumeSessionId: undefined });
    expect(started?.systemPromptAppend).toContain('"Garden"');
    expect(started?.systemPromptAppend).toContain('You: pong');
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
      concurrency: () => 1,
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
});
