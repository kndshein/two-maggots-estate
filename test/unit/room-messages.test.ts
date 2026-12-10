import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomMessages, repoLookup, roomMessages, type RoomLookup } from '../../src/core/lead/room-messages';
import type { AppEvent } from '../../src/shared/ipc';
import type { ChatMessage, MessageBody, NeedsYouItem } from '../../src/shared/models';

let n = 0;
function msg(body: MessageBody, createdAt: number): ChatMessage {
  return { id: `m${++n}`, agentId: 'lead', role: 'assistant', body, createdAt };
}
const say = (text: string, at: number) => msg({ type: 'assistant', text }, at);
const end = (at: number) => msg({ type: 'turn_end', result: 'success' }, at);
const tool = (name: string, input: unknown, at: number) =>
  msg({ type: 'tool', toolUseId: `t${n}`, tool: `mcp__estate__${name}`, input, startedAt: at }, at);
const report = (agentIds: string[], at: number) =>
  msg({ type: 'user', text: 'Done.', from: 'Pip', fromAgentIds: agentIds }, at);
const person = (text: string, at: number) => msg({ type: 'user', text }, at);

const lookup: RoomLookup = {
  room: (ref) => ({ hall: 'r1', r1: 'r1', yard: 'r2', r2: 'r2' })[ref.toLowerCase()],
  agentRoom: (ref) => ({ a1: 'r1', pip: 'r1', a2: 'r2' })[ref.toLowerCase()],
  delegationRoom: (id) => ({ d2: 'r2' })[id],
  issueRoom: (id) => ({ 'ME-1': 'r1' })[id],
};

function run(messages: ChatMessage[], extra: { waiting?: string[]; open?: NeedsYouItem[] } = {}) {
  return roomMessages({
    messages,
    lookup,
    issuesWaiting: new Set(extra.waiting ?? []),
    open: extra.open ?? [],
  });
}

const item = (kind: 'plans' | 'question', createdAt: number) =>
  ({ kind, createdAt }) as unknown as NeedsYouItem;

describe('the majordomo’s latest message per room', () => {
  it('ties a turn’s last reply to the rooms its reports and tool calls name', () => {
    const plan = tool('plan', { task: 'x', room: 'Hall' }, 2);
    const first = say('Asking for plans.', 3);
    const last = say('Bramble is planning it.', 4);
    const got = run([person('Plan ME-1', 1), plan, first, last, end(5)]);
    expect(got).toEqual([
      { roomId: 'r1', messageId: last.id, text: 'Bramble is planning it.', createdAt: 4, waiting: false },
    ]);
  });

  it('takes the latest turn about each room, and ignores replies that only name a room', () => {
    const r1 = say('Pip is done.', 2);
    const r2 = say('Checked on it.', 6);
    const got = run([
      report(['a1'], 1),
      r1,
      end(3),
      tool('check', { delegationId: 'd2' }, 5),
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

  it('reads issues, agents and names, but not other tools (Linear’s) or unknown rooms', () => {
    const about = msg(
      {
        type: 'tool',
        toolUseId: 'x',
        tool: 'mcp__claude_ai_Linear__get_issue',
        input: { room: 'Yard' },
        startedAt: 1,
      },
      1,
    );
    const got = run([
      about,
      tool('about_issue', { issue: { id: 'ME-1', title: 't', url: 'u' } }, 2),
      tool('stop_dev_server', { room: 'Nowhere' }, 3),
      say('On it.', 4),
      end(5),
    ]);
    expect(got.map((m) => m.roomId)).toEqual(['r1']);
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
    const got = run([report(['a1'], 1), before, end(3), tool('check', { agent: 'Pip' }, 4), end(5)]);
    expect(got[0]?.messageId).toBe(before.id);
  });

  it('counts a turn still under way', () => {
    const now = say('Handing it to Pip.', 2);
    expect(run([tool('delegate', { task: 'x', agent: 'pip' }, 1), now])[0]?.messageId).toBe(now.id);
  });

  it('waits on the person for an issue of the room’s, or plans offered from a turn about it', () => {
    const msgs = [
      report(['a1'], 1),
      say('Plans are in.', 2),
      end(3),
      report(['a2'], 4),
      say('Done.', 5),
      end(6),
    ];
    expect(run(msgs).map((m) => m.waiting)).toEqual([false, false]);
    expect(run(msgs, { waiting: ['r2'] }).map((m) => m.waiting)).toEqual([false, true]);
    // Offered as the first turn ended (just before its turn_end is written), though another turn came after.
    expect(run(msgs, { open: [item('plans', 2.5)] }).map((m) => m.waiting)).toEqual([true, false]);
  });

  it('shows the question a turn waits on, until it is answered', () => {
    const ask = tool('ask_papa', { question: 'Which plan?', options: ['A', 'B'] }, 3);
    const msgs = [report(['a1'], 1), say('Two plans.', 2), ask];
    expect(run(msgs, { open: [item('question', 4)] })).toEqual([
      { roomId: 'r1', messageId: ask.id, text: 'Which plan?', createdAt: 3, waiting: true },
    ]);
    expect(run(msgs)[0]).toMatchObject({ text: 'Two plans.', waiting: false });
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

  it('looks up rooms, agents (archived ones too), tasks and issues as the tools do', () => {
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const pip = repos.agents.create({ roomId: hall.id, name: 'Pip', engine: 'claude' });
    const old = repos.agents.create({ roomId: hall.id, name: 'Old', engine: 'claude' });
    repos.agents.archive(old.id);
    const d = repos.delegations.create({
      leadAgentId: 'l',
      workerAgentId: pip.id,
      goalId: 'g',
      task: 't',
      issue: { id: 'ME-9', title: 'T', url: 'u' },
    });
    const look = repoLookup(repos);
    expect(look.room('hall')).toBe(hall.id);
    expect(look.agentRoom('PIP')).toBe(hall.id);
    expect(look.agentRoom('Old')).toBe(hall.id);
    expect(look.delegationRoom(d.id)).toBe(hall.id);
    expect(look.issueRoom('ME-9')).toBe(hall.id);
    expect(look.issueRoom('ME-10')).toBeUndefined();
  });

  it('follows the majordomo’s transcript, telling the window only of changes', () => {
    vi.useFakeTimers();
    const hall = repos.rooms.create({ name: 'Hall', kind: 'repo', path: '/h' });
    const lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' });
    const hub = new EventHub();
    const seen: AppEvent[] = [];
    hub.subscribe((e) => e.type === 'room-messages-changed' && seen.push(e));
    const svc = new RoomMessages({ repos, hub, lead: () => lead, open: () => [] });
    expect(svc.list()).toEqual([]);

    const add = (body: MessageBody) =>
      hub.publish({ type: 'message', message: repos.messages.add(lead.id, body) });
    add({ type: 'tool', toolUseId: 't', tool: 'mcp__estate__plan', input: { room: 'Hall' }, startedAt: 1 });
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
