import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomMessages, roomMessages } from '../../src/core/lead/room-messages';
import type { AppEvent } from '../../src/shared/ipc';
import type { ToolAbout } from '../../src/shared/agent-events';
import type { ChatMessage, MessageBody } from '../../src/shared/models';

let n = 0;
function msg(body: MessageBody, createdAt: number): ChatMessage {
  return { id: `m${++n}`, agentId: 'lead', role: 'assistant', body, createdAt };
}
const say = (text: string, at: number, roomId?: string) =>
  msg({ type: 'assistant', text, ...(roomId ? { roomId } : {}) }, at);
const end = (at: number) => msg({ type: 'turn_end', result: 'success' }, at);
const tool = (name: string, input: unknown, at: number, about: ToolAbout = {}) =>
  msg({ type: 'tool', toolUseId: `t${n}`, tool: `mcp__estate__${name}`, input, startedAt: at, ...about }, at);
const report = (agentIds: string[], at: number) =>
  msg({ type: 'user', text: 'Done.', from: 'Pip', fromAgentIds: agentIds }, at);

const ROOMS = new Set(['r1', 'r2']);
const run = (messages: ChatMessage[]) => roomMessages(messages, ROOMS);

describe('the majordomo’s latest message per room', () => {
  it('is each room’s latest message about it, so one turn can tell two rooms apart', () => {
    const hall = say('Hall: Pip finished ME-1.', 2, 'r1');
    const yard = say('Yard: Bo needs a choice.', 3, 'r2');
    const got = run([report(['a1', 'a2'], 1), hall, yard, say('Anything else?', 4), end(5)]);
    expect(got).toEqual([
      { roomId: 'r1', messageId: hall.id, text: 'Hall: Pip finished ME-1.', createdAt: 2 },
      { roomId: 'r2', messageId: yard.id, text: 'Yard: Bo needs a choice.', createdAt: 3 },
    ]);
  });

  it('ignores replies without a room, however the turn came about, and rooms that are gone', () => {
    const got = run([
      report(['a1'], 1),
      tool('plan', { room: 'Hall' }, 2, { roomIds: ['r1'] }),
      say('Planning it in Hall.', 3),
      say('Old news.', 4, 'gone'),
      end(5),
    ]);
    expect(got).toEqual([]);
  });

  it('keeps a room’s latest, and an empty message doesn’t count', () => {
    const first = say('First.', 1, 'r1');
    const later = say('Later.', 3, 'r1');
    expect(run([first, later, say('  ', 4, 'r1')]).map((m) => m.messageId)).toEqual([later.id]);
  });

  it('shows an ask_papa question naming a room until a later message about the room', () => {
    const ask = tool('ask_papa', { question: 'Which plan?', options: ['A', 'B'] }, 3, {
      roomIds: ['r1', 'r2'],
    });
    const msgs = [say('Two plans.', 2, 'r1'), ask];
    expect(run(msgs)).toEqual([
      { roomId: 'r1', messageId: ask.id, text: 'Which plan?', createdAt: 3 },
      { roomId: 'r2', messageId: ask.id, text: 'Which plan?', createdAt: 3 },
    ]);
    const after = say('Going with A.', 4, 'r1');
    expect(run([...msgs, after]).map((m) => m.messageId)).toEqual([after.id, ask.id]);
    // Other tools naming a room, and ask_papa without one, aren't messages about it.
    expect(
      run([tool('check', {}, 1, { roomIds: ['r1'] }), tool('ask_papa', { question: 'Hm?' }, 2)]),
    ).toEqual([]);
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

  it('follows the majordomo’s transcript and rooms, telling the window only of changes', () => {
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
    add({ type: 'assistant', text: 'Planning.', roomId: hall.id });
    vi.advanceTimersByTime(200);
    expect(svc.list()).toMatchObject([{ roomId: hall.id, text: 'Planning.' }]);
    expect(seen).toHaveLength(1);

    add({ type: 'turn_end', result: 'success' });
    hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
    vi.advanceTimersByTime(200);
    expect(seen).toHaveLength(1);

    repos.rooms.remove(hall.id);
    hub.publish({ type: 'rooms-changed', rooms: repos.rooms.list() });
    vi.advanceTimersByTime(200);
    expect(svc.list()).toEqual([]);
    expect(seen).toHaveLength(2);
    svc.close();
  });
});
