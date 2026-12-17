import { describe, expect, it } from 'vitest';
import type { Ask, AskPayload, ThreadSummary } from '../../src/shared/threads';
import {
  agentWaitsOn,
  answerOf,
  papaAsks,
  roomThreads,
  roomWaitingAsk,
  roomsWaiting,
  waitsOnPapa,
} from '../../src/shared/threads';
import { fakeThreadPeers, testThreads } from '../fakes/fake-threads';

const ask = (id: string, agentId: string, waitsOn: Ask['waitsOn']): Ask => ({
  kind: 'question',
  question: `Which one, ${id}?`,
  id,
  agentId,
  threadId: 't',
  createdAt: 1,
  resolvedAt: null,
  waitsOn,
});

const summary = (id: string, roomId: string | null, lastAt: number, asks: Ask[]): ThreadSummary => ({
  thread: { id, issue: null, title: id, roomId, createdAt: 0 },
  asks,
  latest: null,
  lastAt,
});

describe('thread helpers', () => {
  const a = summary('a', 'hall', 5, [ask('1', 'Madea', 'majordomo')]);
  const b = summary('b', 'hall', 9, [ask('2', 'Madea', 'papa'), ask('3', 'Madeb', 'majordomo')]);
  const c = summary('c', 'loft', 7, []);

  it('tells what waits on the person', () => {
    expect(papaAsks(b).map((x) => x.id)).toEqual(['2']);
    expect(waitsOnPapa(a)).toBe(false);
    expect(waitsOnPapa(b)).toBe(true);
  });

  it("gives an agent's pill the person over the majordomo", () => {
    expect(agentWaitsOn('Madea', [a, b])).toBe('papa');
    expect(agentWaitsOn('Madea', [a])).toBe('majordomo');
    expect(agentWaitsOn('Madeb', [a, b])).toBe('majordomo');
    expect(agentWaitsOn('Madec', [a, b])).toBeNull();
  });

  it("lists a room's threads newest first, and the rooms waiting", () => {
    expect(roomThreads('hall', [a, b, c]).map((s) => s.thread.id)).toEqual(['b', 'a']);
    expect([...roomsWaiting([a, b, c])]).toEqual(['hall']);
  });
});

describe("a room card's way to what waits", () => {
  const at = (a: Ask, threadId: string, createdAt: number, messageId?: string): Ask => ({
    ...a,
    threadId,
    createdAt,
    ...(messageId ? { messageId } : {}),
  });
  const gate = summary('gate', 'hall', 9, [
    at(ask('g1', 'Madea', 'majordomo'), 'gate', 1, 'm-g1'),
    at(ask('g2', 'lead', 'papa'), 'gate', 4, 'm-g2'),
  ]);
  const roof = summary('roof', 'hall', 3, [at(ask('r1', 'Madeb', 'papa'), 'roof', 2)]);
  const loft = summary('loft', 'loft', 5, [at(ask('l1', 'lead', 'papa'), 'loft', 0, 'm-l1')]);

  it("goes to the room's oldest ask waiting on the person, across its threads, with no message when none asked it", () => {
    expect(roomWaitingAsk('hall', [gate, roof, loft])).toEqual({ threadId: 'roof', askId: 'r1' });
    expect(roomWaitingAsk('hall', [gate, loft])).toEqual({
      threadId: 'gate',
      askId: 'g2',
      messageId: 'm-g2',
    });
  });

  it('is there exactly for the rooms waiting: never for one whose asks wait on the majordomo', () => {
    const onlyMajordomo = summary('shed', 'yard', 1, [
      at(ask('s1', 'Madea', 'majordomo'), 'shed', 0, 'm-s1'),
    ]);
    const all = [gate, roof, loft, onlyMajordomo];
    expect(roomWaitingAsk('yard', all)).toBeNull();
    expect(roomWaitingAsk('nowhere', all)).toBeNull();
    for (const room of ['hall', 'loft', 'yard', 'nowhere'])
      expect(roomWaitingAsk(room, all) !== null).toBe(roomsWaiting(all).has(room));
  });

  it("counts a notice as waiting, and keeps no answer on one, a crew offer's either", () => {
    const notice: Ask = { ...ask('n1', 'lead', 'papa'), kind: 'notice', notice: 'The paint is back-ordered' };
    expect(roomWaitingAsk('yard', [summary('paint', 'yard', 1, [notice])])).toMatchObject({ askId: 'n1' });
    // Even with an answer stored on it by mistake: those kinds aren't answered.
    expect(answerOf({ ...notice, answer: 'Seen' } as AskPayload)).toBeUndefined();
    expect(
      answerOf({ kind: 'crew', agentIds: ['Madea'], kept: true, answer: 'Yes' } as AskPayload),
    ).toBeUndefined();
    expect(answerOf({ kind: 'question', question: 'Which?', answer: 'Oak' })).toBe('Oak');
  });
});

describe('the threads service the tests run on', () => {
  it("keeps an agent's question on the majordomo until it asks the person, then answers the agent", async () => {
    const { peers, sent } = fakeThreadPeers();
    const svc = testThreads(peers);
    const t = svc.resolve({ new: 'Which colour', room: 'hall' });
    const q = svc.raise('Madea', t.id, { kind: 'question', question: 'Red or blue?' });
    expect(svc.raise('Madea', t.id, { kind: 'question', question: 'Red or blue?' }).id).toBe(q.id);
    expect(q.waitsOn).toBe('majordomo');
    expect(svc.waiting()).toEqual([]);

    svc.asked('m1', [q.id]);
    expect(svc.openAsks({ waitsOn: 'papa' }).map((x) => [x.id, x.messageId])).toEqual([[q.id, 'm1']]);
    expect(svc.waiting()).toHaveLength(1);

    await svc.answer(q.id, 'Blue');
    expect(sent.toAgent.map((s) => s.answer)).toEqual(['Blue']);
    expect(svc.waiting()).toEqual([]);
  });

  it("keeps the person's answer to the majordomo in the thread, and an ask open if its answer couldn't go", async () => {
    const { peers } = fakeThreadPeers({
      toAgent: async () => {
        throw new Error('The agent is gone.');
      },
    });
    const svc = testThreads(peers);
    const t = svc.resolve({ new: 'Paint' });
    const mine = svc.raise('lead', t.id, { kind: 'question', question: 'Gloss or matte?' });
    expect(mine.waitsOn).toBe('papa');
    await svc.answer(mine.id, 'Matte');
    const h = svc.history(t.id);
    expect(h.entries.map((e) => [e.role, e.askIds])).toEqual([['answers', [mine.id]]]);
    expect(h.asks[0]).toMatchObject({ answer: 'Matte', resolvedAt: expect.any(Number) });

    const theirs = svc.raise('Madea', t.id, { kind: 'question', question: 'Which brush?' });
    await expect(svc.answer(theirs.id, 'The wide one')).rejects.toThrow('gone');
    expect(svc.openAsks().map((a) => a.id)).toEqual([theirs.id]);
    expect(() => svc.dismiss('nope')).toThrow();
  });

  it("relays the person's words to an agent, and merges a thread into its issue's", async () => {
    const { peers, sent } = fakeThreadPeers();
    const svc = testThreads(peers);
    const plan = svc.resolve({ new: 'Fence plan' });
    const q = svc.raise('Madea', plan.id, { kind: 'question', question: 'Oak or pine?' });
    svc.place('said', [{ threadId: plan.id, part: [0, 4] }]);
    await svc.relay(q.id, 'Oak', 'said');
    expect(sent.toAgent.map((s) => s.answer)).toEqual(['Oak']);
    expect(svc.history(plan.id).asks[0]).toMatchObject({ answer: 'Oak' });

    const issued = svc.resolve({ issueId: 'SAMPLE-7' });
    const kept = svc.threads.setIssue(plan.id, { id: 'SAMPLE-7', title: 'Mend the fence', url: '' });
    expect(kept.id).toBe(issued.id);
    // Its old id still finds the one it went into (queued work names it, say).
    expect(svc.threads.get(plan.id)?.id).toBe(issued.id);
    expect(svc.history(issued.id).asks.map((a) => a.id)).toEqual([q.id]);
  });

  it("tells where each of the majordomo's messages sits, through closed asks too, and which changed", async () => {
    const { peers } = fakeThreadPeers();
    const svc = testThreads(peers);
    const changed: string[][] = [];
    svc.onChange((ids) => changed.push(ids));
    const shed = svc.resolve({ new: 'Shed' });
    const gate = svc.resolve({ new: 'Gate' });
    const q = svc.raise('Madea', gate.id, { kind: 'question', question: 'Latch or bolt?' });
    svc.place('both', [{ threadId: shed.id }]);
    svc.asked('both', [q.id]);
    svc.fold(['report'], 'both');
    svc.settle('said', [q.id]);
    expect(changed.slice(3)).toEqual([['both'], ['both'], ['report'], ['said']]);
    expect(svc.messageThreads(['both', 'report', 'said', 'none'])).toEqual([
      { messageId: 'both', threadIds: [shed.id, gate.id], role: 'asks', askIds: [q.id], under: null },
      { messageId: 'report', threadIds: [], role: 'details', askIds: [], under: 'both' },
      { messageId: 'said', threadIds: [gate.id], role: 'settles', askIds: [q.id], under: null },
    ]);
  });
});
