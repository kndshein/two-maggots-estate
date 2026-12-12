import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomMessages, repoLookup, roomMessages, type RoomLookup } from '../../src/core/lead/room-messages';
import type { AppEvent } from '../../src/shared/ipc';
import type { ToolAbout } from '../../src/shared/agent-events';
import type { ChatMessage, MessageBody } from '../../src/shared/models';

let n = 0;
function msg(body: MessageBody, createdAt: number): ChatMessage {
  return { id: `m${++n}`, agentId: 'lead', role: 'assistant', body, createdAt };
}
const say = (text: string, at: number) => msg({ type: 'assistant', text }, at);
const end = (at: number) => msg({ type: 'turn_end', result: 'success' }, at);
/** `about`: the ids the call saved (ToolAbout). */
const tool = (name: string, input: unknown, at: number, about: ToolAbout = {}) =>
  msg({ type: 'tool', toolUseId: `t${n}`, tool: `mcp__estate__${name}`, input, startedAt: at, ...about }, at);
const report = (agentIds: string[], at: number) =>
  msg({ type: 'user', text: 'Done.', from: 'Pip', fromAgentIds: agentIds }, at);
const person = (text: string, at: number, queuedAt?: number) => msg({ type: 'user', text, queuedAt }, at);

// Rooms r1 (Hall) and r2 (Yard); agents a1 (Pip, in Hall) and a2 (in Yard).
const lookup: RoomLookup = {
  room: (id) => ({ r1: 'r1', r2: 'r2' })[id],
  agentRoom: (id) => ({ a1: 'r1', a2: 'r2' })[id],
  issueRoom: (id) => ({ 'ME-1': 'r1' })[id],
};
const HALL = { roomIds: ['r1'] };
const YARD = { roomIds: ['r2'] };
const PIP = { agentIds: ['a1'] };

function run(messages: ChatMessage[]) {
  return roomMessages({ messages, lookup });
}

describe('the majordomo’s latest message per room', () => {
  it('ties a turn’s last reply to the rooms its reports and tool calls acted on', () => {
    const plan = tool('plan', { task: 'x', room: 'Hall' }, 2, HALL);
    const first = say('Asking for plans.', 3);
    const last = say('Bramble is planning it.', 4);
    const got = run([person('Plan ME-1', 1), plan, first, last, end(5)]);
    expect(got).toEqual([
      { roomId: 'r1', messageId: last.id, text: 'Bramble is planning it.', createdAt: 4 },
    ]);
  });

  it('takes the latest turn about each room, and ignores replies that only name a room', () => {
    const r1 = say('Pip is done.', 2);
    const r2 = say('Checked on it.', 6);
    const got = run([
      report(['a1'], 1),
      r1,
      end(3),
      tool('check', { delegationId: 'd2' }, 5, { agentIds: ['a2'] }),
      r2,
      end(7),
      person('What about Hall?', 8),
      say('Hall is quiet.', 9),
      end(10),
    ]);
    expect(got.map((m) => [m.roomId, m.messageId])).toEqual([
      ['r1', r1.id],
      ['r2', r2.id],
    ]);
  });

  it('goes by saved ids and an issue alone, not names, other tools (Linear’s) or rooms that are gone', () => {
    const about = msg(
      {
        type: 'tool',
        toolUseId: 'x',
        tool: 'mcp__claude_ai_Linear__get_issue',
        input: { room: 'Yard' },
        startedAt: 1,
        ...YARD,
      },
      1,
    );
    const got = run([
      about,
      tool('about_issue', { issue: { id: 'ME-1', title: 't', url: 'u' } }, 2),
      tool('stop_dev_server', { room: 'Nowhere' }, 3, { roomIds: ['gone'] }),
      // Named, but nothing saved (it failed, or matched no one then): no room, not even the issue's.
      tool('delegate', { task: 'x', agent: 'Pip' }, 3.1),
      tool('plan', { task: 'x', room: 'Yard', issue: { id: 'ME-1', title: 't', url: 'u' } }, 3.2),
      say('On it.', 4),
      end(5),
    ]);
    expect(got.map((m) => m.roomId)).toEqual(['r1']);
    expect(run([tool('delegate', { task: 'x', room: 'Yard' }, 1), say('Hm.', 2), end(3)])).toEqual([]);
  });

  it('doesn’t tie the app’s notes, which can land between turns, to the next turn', () => {
    const got = run([
      msg({ type: 'note', text: 'Pip’s plan is in; waiting for the others.', agentId: 'a1' }, 1),
      person('What’s queued?', 2),
      tool('list_queue', {}, 3),
      say('Nothing.', 4),
      end(5),
    ]);
    expect(got).toEqual([]);
  });

  it('skips a turn with no reply, keeping the room’s earlier message', () => {
    const before = say('Pip is done.', 2);
    const got = run([report(['a1'], 1), before, end(3), tool('check', { agent: 'Pip' }, 4, PIP), end(5)]);
    expect(got[0]?.messageId).toBe(before.id);
  });

  it('counts a turn still under way', () => {
    const now = say('Handing it to Pip.', 2);
    expect(run([tool('delegate', { task: 'x', agent: 'pip' }, 1, PIP), now])[0]?.messageId).toBe(now.id);
  });

  it('ties the app’s message about a room (queued work that could start) to that room', () => {
    const app = msg(
      { type: 'user', text: 'A slot is free in Yard: start ME-2?', from: 'App', fromRoomIds: ['r2'] },
      1,
    );
    const reply = say('Yard can take ME-2. Start it?', 2);
    expect(run([app, reply, end(3)])).toEqual([
      { roomId: 'r2', messageId: reply.id, text: 'Yard can take ME-2. Start it?', createdAt: 2 },
    ]);
    // A room that's gone since isn't one.
    const gone = msg({ type: 'user', text: 'x', from: 'App', fromRoomIds: ['gone'] }, 4);
    expect(run([gone, say('Hm.', 5), end(6)])).toEqual([]);
  });

  it('shows the question a turn asks with ask_papa as its latest message, until it says more', () => {
    const ask = tool('ask_papa', { question: 'Which plan?', options: ['A', 'B'] }, 3, YARD);
    const msgs = [report(['a1'], 1), say('Two plans.', 2), ask];
    expect(run(msgs)).toEqual([
      { roomId: 'r1', messageId: ask.id, text: 'Which plan?', createdAt: 3 },
      { roomId: 'r2', messageId: ask.id, text: 'Which plan?', createdAt: 3 },
    ]);
    const after = say('Going with A.', 4);
    expect(run([...msgs, after, end(5)]).map((m) => m.messageId)).toEqual([after.id, after.id]);
  });

  it('doesn’t tie a turn that only read an agent’s chat to its room', () => {
    const msgs = [
      person('What did Pip say to you?', 1),
      tool('read_chat', { agent: 'Pip' }, 2, PIP),
      say('Tests pass.', 3),
      end(4),
    ];
    expect(run(msgs)).toEqual([]);
  });
});

describe('RoomMessages', () => {
  let dir: string;
  let repos: Repos;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-rm-'));
    repos = createRepos(openDatabase(join(dir, 'test.sqlite')));
  });
  afterEach(() => {
    vi.useRealTimers();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('looks up rooms and agents (archived ones too) by id only, and issues by their latest hand-out', () => {
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const pip = repos.agents.create({ roomId: hall.id, name: 'Pip', engine: 'claude' });
    const old = repos.agents.create({ roomId: hall.id, name: 'Old', engine: 'claude' });
    repos.agents.archive(old.id);
    repos.delegations.create({
      leadAgentId: 'l',
      workerAgentId: pip.id,
      goalId: 'g',
      task: 't',
      issue: { id: 'ME-9', title: 'T', url: 'u' },
    });
    const look = repoLookup(repos);
    expect(look.room(hall.id)).toBe(hall.id);
    expect(look.room('Hall')).toBeUndefined();
    expect(look.room('gone')).toBeUndefined();
    expect(look.agentRoom(pip.id)).toBe(hall.id);
    expect(look.agentRoom(old.id)).toBe(hall.id);
    expect(look.agentRoom('Pip')).toBeUndefined();
    expect(look.issueRoom('ME-9')).toBe(hall.id);
    expect(look.issueRoom('ME-10')).toBeUndefined();
  });

  it('credits the agent a call acted on, not a later one of the same name, and a room renamed since', () => {
    // From before names were never reused: an archived Pip in Hall, a live one in Yard.
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const yard = repos.rooms.create({ name: 'Yard', kind: 'repo', path: '/y' });
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    const oldPip = repos.agents.create({ roomId: hall.id, name: 'Pip', engine: 'claude' });
    repos.agents.archive(oldPip.id);
    repos.agents.create({ roomId: yard.id, name: 'Pip', engine: 'claude' });
    const add = (body: MessageBody) => repos.messages.add(lead.id, body);
    const call = (input: unknown, about: ToolAbout) =>
      add({ type: 'tool', toolUseId: 't', tool: 'mcp__estate__check', input, startedAt: 1, ...about });
    call({ agent: 'Pip' }, { agentIds: [oldPip.id] });
    add({ type: 'assistant', text: 'Pip is done.' });
    add({ type: 'turn_end', result: 'success' });
    repos.rooms.update(yard.id, { name: 'Shed' });
    call({ room: 'Yard' }, { roomIds: [yard.id] });
    add({ type: 'assistant', text: 'Yard is quiet.' });
    add({ type: 'turn_end', result: 'success' });
    const got = new RoomMessages({ repos, hub: new EventHub(), lead: () => lead }).list();
    expect(Object.fromEntries(got.map((m) => [m.roomId, m.text]))).toEqual({
      [hall.id]: 'Pip is done.',
      [yard.id]: 'Yard is quiet.',
    });
  });

  it('follows the majordomo’s transcript, telling the window only of changes', () => {
    vi.useFakeTimers();
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    const hub = new EventHub();
    const seen: AppEvent[] = [];
    hub.subscribe((e) => e.type === 'room-messages-changed' && seen.push(e));
    const svc = new RoomMessages({ repos, hub, lead: () => lead });
    expect(svc.list()).toEqual([]);

    const add = (body: MessageBody) =>
      hub.publish({ type: 'message', message: repos.messages.add(lead.id, body) });
    add({
      type: 'tool',
      toolUseId: 't',
      tool: 'mcp__estate__plan',
      input: { room: 'Hall' },
      startedAt: 1,
      roomIds: [hall.id],
    });
    add({ type: 'assistant', text: 'Planning.' });
    vi.advanceTimersByTime(200);
    expect(svc.list()).toMatchObject([{ roomId: hall.id, text: 'Planning.' }]);
    expect(seen).toHaveLength(1);

    add({ type: 'turn_end', result: 'success' });
    hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
    vi.advanceTimersByTime(200);
    expect(seen).toHaveLength(1);
    svc.close();
  });
});
