import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import {
  backfillRoomMessages,
  backfillRooms,
  repoLookup,
  type RoomLookup,
} from '../../src/core/lead/room-messages-backfill';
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
const person = (text: string, at: number) => msg({ type: 'user', text }, at);

// Rooms r1 (Hall) and r2 (Yard); agents a1 (Pip, in Hall) and a2 (in Yard).
const lookup: RoomLookup = {
  room: (id) => ({ r1: 'r1', r2: 'r2' })[id],
  agentRoom: (id) => ({ a1: 'r1', a2: 'r2' })[id],
  issueRoom: (id) => ({ 'ME-1': 'r1' })[id],
};
const HALL = { roomIds: ['r1'] };
const YARD = { roomIds: ['r2'] };
const PIP = { agentIds: ['a1'] };

const run = (messages: ChatMessage[]) => [...backfillRooms(messages, lookup)];

describe('giving older replies their room', () => {
  it('gives a turn’s last reply the one room its reports and tool calls acted on', () => {
    const plan = tool('plan', { task: 'x', room: 'Hall' }, 2, HALL);
    const last = say('Bramble is planning it.', 4);
    expect(run([person('Plan ME-1', 1), plan, say('Asking for plans.', 3), last, end(5)])).toEqual([
      [last.id, 'r1'],
    ]);
  });

  it('leaves a turn about several rooms, or none, without one', () => {
    expect(run([report(['a1', 'a2'], 1), say('Both done.', 2), end(3)])).toEqual([]);
    expect(run([person('What about Hall?', 1), say('Hall is quiet.', 2), end(3)])).toEqual([]);
  });

  it('goes turn by turn', () => {
    const r1 = say('Pip is done.', 2);
    const r2 = say('Checked on it.', 6);
    expect(
      run([
        report(['a1'], 1),
        r1,
        end(3),
        tool('check', { delegationId: 'd2' }, 5, { agentIds: ['a2'] }),
        r2,
        end(7),
      ]),
    ).toEqual([
      [r1.id, 'r1'],
      [r2.id, 'r2'],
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
    const reply = say('On it.', 4);
    expect(
      run([
        about,
        tool('about_issue', { issue: { id: 'ME-1', title: 't', url: 'u' } }, 2),
        tool('stop_dev_server', { room: 'Nowhere' }, 3, { roomIds: ['gone'] }),
        tool('delegate', { task: 'x', agent: 'Pip' }, 3.1),
        tool('plan', { task: 'x', room: 'Yard', issue: { id: 'ME-1', title: 't', url: 'u' } }, 3.2),
        reply,
        end(5),
      ]),
    ).toEqual([[reply.id, 'r1']]);
    expect(run([tool('delegate', { task: 'x', room: 'Yard' }, 1), say('Hm.', 2), end(3)])).toEqual([]);
  });

  it('doesn’t tie the app’s notes, or a turn that only read an agent’s chat, to a room', () => {
    expect(
      run([
        msg({ type: 'note', text: 'Pip’s plan is in.', agentId: 'a1' }, 1),
        person('What did Pip say?', 2),
        tool('read_chat', { agent: 'Pip' }, 3, PIP),
        say('Tests pass.', 4),
        end(5),
      ]),
    ).toEqual([]);
  });

  it('ties the app’s message about a room to it, and skips turns with no reply or a room already', () => {
    const reply = say('Yard can take ME-2. Start it?', 2);
    const app = msg({ type: 'user', text: 'Start ME-2?', from: 'App', fromRoomIds: ['r2'] }, 1);
    expect(run([app, reply, end(3)])).toEqual([[reply.id, 'r2']]);
    expect(run([tool('check', { agent: 'Pip' }, 4, PIP), end(5)])).toEqual([]);
    const tagged = msg({ type: 'assistant', text: 'Done.', roomId: 'r2' }, 2);
    expect(run([report(['a1'], 1), tagged, end(3)])).toEqual([]);
  });
});

describe('backfillRoomMessages', () => {
  let dir: string;
  let repos: Repos;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-bf-'));
    repos = createRepos(openDatabase(join(dir, 'test.sqlite')));
  });
  afterEach(() => {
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
    expect(look.agentRoom(pip.id)).toBe(hall.id);
    expect(look.agentRoom(old.id)).toBe(hall.id);
    expect(look.agentRoom('Pip')).toBeUndefined();
    expect(look.issueRoom('ME-9')).toBe(hall.id);
    expect(look.issueRoom('ME-10')).toBeUndefined();
  });

  it('writes the room onto older replies once, crediting the agent a call acted on, and changes nothing else', () => {
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const yard = repos.rooms.create({ name: 'Yard', kind: 'repo', path: '/y' });
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    // From before names were never reused: an archived Pip in Hall, a live one in Yard.
    const oldPip = repos.agents.create({ roomId: hall.id, name: 'Pip', engine: 'claude' });
    repos.agents.archive(oldPip.id);
    repos.agents.create({ roomId: yard.id, name: 'Pip', engine: 'claude' });
    const add = (body: MessageBody) => repos.messages.add(lead.id, body);
    const call = (input: unknown, about: ToolAbout) =>
      add({ type: 'tool', toolUseId: 't', tool: 'mcp__estate__check', input, startedAt: 1, ...about });
    call({ agent: 'Pip' }, { agentIds: [oldPip.id] });
    const hallReply = add({ type: 'assistant', text: 'Pip is done.' });
    add({ type: 'turn_end', result: 'success' });
    call({ room: 'Yard' }, { roomIds: [yard.id] });
    const yardReply = add({ type: 'assistant', text: 'Yard is quiet.' });
    add({ type: 'turn_end', result: 'success' });
    add({ type: 'user', text: 'Thanks' });
    const plain = add({ type: 'assistant', text: 'Any time.' });
    add({ type: 'turn_end', result: 'success' });
    const before = repos.messages.list(lead.id);

    expect(backfillRoomMessages(repos)).toBe(2);
    const after = new Map(repos.messages.list(lead.id).map((m) => [m.id, m]));
    expect(after.get(hallReply.id)?.body).toEqual({
      type: 'assistant',
      text: 'Pip is done.',
      roomId: hall.id,
    });
    expect(after.get(yardReply.id)?.body).toEqual({
      type: 'assistant',
      text: 'Yard is quiet.',
      roomId: yard.id,
    });
    for (const m of before)
      if (m.id !== hallReply.id && m.id !== yardReply.id) expect(after.get(m.id)).toEqual(m);
    expect(after.get(plain.id)?.body).toEqual({ type: 'assistant', text: 'Any time.' });

    // Done once: a later untagged reply stays as it is.
    call({ room: 'Hall' }, { roomIds: [hall.id] });
    add({ type: 'assistant', text: 'Hall later.' });
    add({ type: 'turn_end', result: 'success' });
    expect(backfillRoomMessages(repos)).toBeNull();
    expect(repos.messages.list(lead.id).at(-2)?.body).toEqual({ type: 'assistant', text: 'Hall later.' });
  });
});
