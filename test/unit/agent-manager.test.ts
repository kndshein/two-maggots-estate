import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
    dir = mkdtempSync(join(tmpdir(), 'twerk-mgr-'));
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

  it('creates an agent and announces it', () => {
    const agent = manager.create({ roomId, name: 'Pip' });
    expect(agent).toMatchObject({ name: 'Pip', engine: 'claude', status: 'idle' });
    expect(events.at(-1)).toMatchObject({ type: 'agents-changed' });
  });

  it('starts a session in the room folder and persists the chat', async () => {
    const agent = manager.create({ roomId, name: 'Pip' });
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
    const agent = manager.create({ roomId, name: 'Pip' });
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
    const agent = manager.create({ roomId, name: 'Pip' });
    await expect(manager.send(agent.id, 'hi')).rejects.toThrow(/API key/);
    expect(engine.started).toHaveLength(0);
    expect(transcript(agent.id)).toEqual([]);
  });

  it('interrupts a running turn', async () => {
    const agent = manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.long);
    await until(() => events.some((e) => e.type === 'agent-event' && e.event.kind === 'assistant_text'));
    await manager.interrupt(agent.id);
    await until(() => transcript(agent.id).some((b) => b.type === 'turn_end'));
    expect(transcript(agent.id).at(-1)).toEqual({ type: 'turn_end', result: 'interrupted' });
  });

  it('resumes the stored session after a stop', async () => {
    const agent = manager.create({ roomId, name: 'Pip' });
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
    const agent = manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.toolDeny);
    await until(() => events.some((e) => e.type === 'agent-event' && e.event.kind === 'permission_request'));
    await manager.stop(agent.id);
    expect(events.some((e) => e.type === 'permission-resolved' && e.outcome === 'cancelled')).toBe(true);
  });

  it('removes a room after stopping its agents', async () => {
    const agent = manager.create({ roomId, name: 'Pip' });
    await manager.send(agent.id, PROMPTS.hello);
    await manager.removeRoom(roomId);
    expect(repos.rooms.list()).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it('archives an agent', async () => {
    const agent = manager.create({ roomId, name: 'Pip' });
    await manager.archive(agent.id);
    expect(manager.list()).toEqual([]);
    await expect(manager.send(agent.id, 'hi')).rejects.toThrow(/no longer exists/);
  });
});
