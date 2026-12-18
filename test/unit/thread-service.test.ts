import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepos, openDatabase } from '../../src/core/db';
import type { IThreadService, ThreadPeers } from '../../src/core/threads/types';
import { APP_SENDER, type ChatMessage } from '../../src/shared/models';
import { roomsWaiting, waitingSince, waitsOnPapa, type AskRow } from '../../src/shared/threads';
import { fakeThreadPeers, testThreads, type TestThreads } from '../fakes/fake-threads';

type Made = { svc: IThreadService; messages: Map<string, ChatMessage> };

/** The service over the in-memory repos. */
function fakeRepos(peers: ThreadPeers): Made {
  const svc = testThreads(peers);
  return { svc, messages: svc.messages };
}

/**
 * The service over the SQLite ones, as the app runs it. Their clock ticks a
 * millisecond a read, as the fake repos' does: a test runs in one
 * millisecond, so what came later would sometimes tie with what came before.
 */
function sqlite(peers: ThreadPeers): Made {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now++);
  const repos = createRepos(openDatabase(':memory:'));
  const svc = testThreads(peers, { threads: repos.threads, asks: repos.asks, links: repos.threadLinks });
  return { svc, messages: svc.messages };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const said = (id: string, agentId: string, text: string, createdAt: number, role: 'assistant' | 'user') =>
  ({
    id,
    agentId,
    role,
    body: role === 'assistant' ? { type: 'assistant', text } : { type: 'user', text },
    createdAt,
  }) as ChatMessage;

const question = (q: string) => ({ kind: 'question' as const, question: q });
const prompt = (requestId: string, more: { plan?: true; personOnly?: string } = {}) => ({
  kind: 'permission' as const,
  requestId,
  tool: 'Bash',
  input: { command: 'ls' },
  ...more,
});

// Both, so the fake repos the other tests run on can't differ from the real ones unseen.
describe.each([
  ['the in-memory repos', fakeRepos],
  ['the SQLite repos', sqlite],
])('the threads service over %s (the contract)', (_name, make) => {
  it("keeps an agent's ask on the majordomo until it asks the person, then on them", () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Gate colour', room: 'yard' });
    const q = svc.raise('Madea', t.id, question('Green or grey?'));
    expect(q.waitsOn).toBe('majordomo');
    expect(svc.waiting()).toEqual([]);
    expect(svc.openAsks({ waitsOn: 'majordomo' }).map((a) => a.id)).toEqual([q.id]);

    svc.asked('m1', [q.id]);
    expect(svc.openAsks({ waitsOn: 'papa' }).map((a) => [a.id, a.messageId])).toEqual([[q.id, 'm1']]);
    svc.asked('m2', [q.id], true);
    expect(svc.openAsks()[0]?.messageId).toBe('m2');
    expect(svc.waiting()).toHaveLength(1);
  });

  it('puts what only the person may answer, and the majordomo’s own and crew asks, on them', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Shed' });
    expect(svc.raise('Madea', t.id, prompt('r1', { plan: true })).waitsOn).toBe('papa');
    expect(svc.raise('Madea', t.id, prompt('r2', { personOnly: 'Deletes files' })).waitsOn).toBe('papa');
    expect(svc.raise('Madea', t.id, prompt('r3')).waitsOn).toBe('majordomo');
    expect(svc.raise('lead', t.id, question('Paint it?')).waitsOn).toBe('papa');
    expect(svc.raise('Madea', svc.crew('yard').id, { kind: 'crew', agentIds: ['Madea'] }).waitsOn).toBe(
      'papa',
    );
  });

  it('closes an ask gone moot before the sweep saw it when it’s answered, and sends nothing, unless the person’s words settle it', async () => {
    // Its agent archived since: the sweep would close its asks.
    const { peers, sent } = fakeThreadPeers({ settled: (a) => a.agentId === 'Madea' });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Gate hinges', room: 'yard' });
    const q = svc.raise('Madea', t.id, question('Brass or green?'));
    const p = svc.raise('Madea', t.id, prompt('r1'));
    await expect(svc.answer(q.id, 'Green')).rejects.toThrow('has closed');
    await expect(svc.relay(p.id, 'Yes', 'm1')).rejects.toThrow('has closed');
    expect(svc.openAsks({ threadId: t.id })).toEqual([]);
    expect(sent.toAgent).toEqual([]);
    const words = svc.raise('Madea', t.id, {
      ...question('Hang it today?'),
      settle: { room: { id: 'yard', name: 'Yard' }, handOut: 'h1' },
    });
    await svc.answer(words.id, 'Yes');
    expect(sent.toAgent).toEqual([expect.objectContaining({ answer: 'Yes' })]);
  });

  it('keeps a notice on the person until they mark it seen: never answered, nor sent anywhere', async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Gate hinges', room: 'yard' });
    const n = svc.raise('lead', t.id, { kind: 'notice', notice: 'The hinges came in brass, not green' });
    expect(n.waitsOn).toBe('papa');
    expect(roomsWaiting(svc.summaries())).toEqual(new Set(['yard']));
    await expect(svc.answer(n.id, 'Fine')).rejects.toThrow('seen, not answered');
    svc.dismiss(n.id);
    expect(svc.openAsks({ threadId: t.id })).toEqual([]);
    expect(svc.history(t.id).asks[0]).toMatchObject({ kind: 'notice', resolvedAt: expect.any(Number) });
    expect(svc.history(t.id).asks[0]).not.toHaveProperty('answer');
    expect(sent.toMajordomo).toEqual([]);
    expect(sent.toAgent).toEqual([]);
  });

  it("puts the app's own asks on the person and sends their answers to the majordomo", async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Choose a plan' });
    const q = svc.raise(APP_SENDER, t.id, question('Which plan?'));
    expect(q.waitsOn).toBe('papa');
    await svc.answer(q.id, 'The second');
    expect(sent.toAgent).toEqual([]);
    expect(sent.toMajordomo).toEqual([{ text: 'The second', threadId: t.id, answering: q.id }]);
  });

  it("keeps one crew thread per room, titled from the room's name as it is now, and crew offers only there", () => {
    const names = new Map([['yard', 'Back yard']]);
    const { svc } = make(fakeThreadPeers({ roomName: (id) => names.get(id) }).peers);
    const changed: string[][] = [];
    svc.onChange((ids) => changed.push(ids));
    const yard = svc.crew('yard');
    expect(yard).toMatchObject({ title: 'Crew: Back yard', roomId: 'yard', issue: null, crew: true });
    expect(svc.crew('yard').id).toBe(yard.id);
    expect(svc.crew('loft').id).not.toBe(yard.id);
    names.set('yard', 'Garden');
    expect(svc.get(yard.id)?.title).toBe('Crew: Garden');
    // Made once each for yard and loft; found again without a change.
    expect(changed).toEqual([[], []]);
    expect(svc.resolve({ new: 'Loose', room: 'yard' }).crew).toBeUndefined();
    const offer = svc.raise('Madea', yard.id, { kind: 'crew', agentIds: ['Madea'] });
    expect(svc.raise(APP_SENDER, yard.id, { kind: 'crew', agentIds: ['Madea'] }).id).toBe(offer.id);

    const elsewhere = svc.resolve({ new: 'Spare agents', room: 'yard' });
    expect(() => svc.raise('Madea', elsewhere.id, { kind: 'crew', agentIds: ['Madea'] })).toThrow(
      'crew thread',
    );
    expect(svc.openAsks().map((a) => a.id)).toEqual([offer.id]);
  });

  it('withdraws an ask that no longer applies: closed with no answer, nor kept', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.crew('yard');
    const crew = svc.raise('Madea', t.id, { kind: 'crew', agentIds: ['Madea', 'Madeb'] });
    const q = svc.raise('Madea', svc.resolve({ new: 'Hedge' }).id, question('Trim it?'));
    const changed: string[][] = [];
    svc.onChange((ids) => changed.push(ids));
    svc.withdraw(crew.id);
    svc.withdraw(q.id);
    expect(changed).toEqual([[], []]);
    const closed = svc.history(t.id).asks[0]!;
    expect(closed.resolvedAt).not.toBeNull();
    expect(closed).not.toHaveProperty('kept');
    expect(svc.openAsks()).toEqual([]);
    expect(svc.waiting()).toEqual([]);
    expect(svc.summaries().find((s) => s.thread.id === t.id)).toMatchObject({ asks: [] });

    svc.withdraw(crew.id);
    expect(changed).toHaveLength(2);
    expect(() => svc.withdraw('nope')).toThrow();
  });

  it('narrows an open ask in place: the same one, with a change told', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.crew('yard');
    const crew = svc.raise('Madea', t.id, { kind: 'crew', agentIds: ['Madea', 'Madeb'] });
    const changed: string[][] = [];
    svc.onChange((ids) => changed.push(ids));
    const narrowed = svc.update(crew.id, { kind: 'crew', agentIds: ['Madeb'] });
    expect(narrowed).toMatchObject({ id: crew.id, agentIds: ['Madeb'], waitsOn: 'papa', resolvedAt: null });
    expect(svc.openAsks().map((a) => [a.id, a.kind === 'crew' && a.agentIds])).toEqual([
      [crew.id, ['Madeb']],
    ]);
    expect(svc.waiting()).toHaveLength(1);
    expect(changed).toEqual([[]]);
    svc.update(crew.id, { kind: 'crew', agentIds: ['Madeb'] });
    expect(changed).toEqual([[]]);

    expect(() => svc.update(crew.id, question('Keep them?'))).toThrow();
    expect(() => svc.update(crew.id, { kind: 'crew', agentIds: ['Madeb'], kept: true })).toThrow();
    const q = svc.raise('Madea', svc.resolve({ new: 'Gate' }).id, question('Latch?'));
    expect(() => svc.update(q.id, { kind: 'question', question: 'Latch?', answer: 'Yes' })).toThrow();
    svc.withdraw(crew.id);
    expect(() => svc.update(crew.id, { kind: 'crew', agentIds: [] })).toThrow();
    expect(() => svc.update('nope', { kind: 'crew', agentIds: [] })).toThrow();
  });

  it("gives a thread's latest from the majordomo, else the person, newest by time, never an agent's words", () => {
    const { svc, messages } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Barn' });
    const latest = () => svc.summaries()[0]?.latest?.messageId ?? null;
    messages.set('a1', said('a1', 'Madea', 'Roof is done.', 100, 'assistant'));
    messages.set('f1', {
      ...said('f1', 'lead', 'Madea: roof is done', 110, 'user'),
      body: { type: 'user', text: 'Madea: roof is done', from: 'Madea' },
    } as ChatMessage);
    svc.place('a1', [{ threadId: t.id }]);
    svc.place('f1', [{ threadId: t.id }]);
    expect(latest()).toBeNull();
    messages.set('p2', said('p2', 'lead', 'And the doors', 95, 'user'));
    messages.set('p1', said('p1', 'lead', 'Paint the barn red', 90, 'user'));
    svc.place('p2', [{ threadId: t.id }]);
    svc.place('p1', [{ threadId: t.id }]);
    expect(latest()).toBe('p2');
    messages.set('m2', said('m2', 'lead', 'Doors too.', 80, 'assistant'));
    messages.set('m1', said('m1', 'lead', 'Red it is.', 70, 'assistant'));
    svc.place('m2', [{ threadId: t.id }]);
    svc.place('m1', [{ threadId: t.id }]);
    expect(latest()).toBe('m2');
  });

  it('keeps one ask for an equal open one from the same agent in the same thread', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Hedge' });
    const u = svc.resolve({ new: 'Pond' });
    const q = svc.raise('Madea', t.id, question('Trim it?'));
    expect(svc.raise('Madea', t.id, question('Trim it?')).id).toBe(q.id);
    expect(svc.raise('Madeb', t.id, question('Trim it?')).id).not.toBe(q.id);
    expect(svc.raise('Madea', u.id, question('Trim it?')).id).not.toBe(q.id);
    expect(svc.openAsks()).toHaveLength(3);
  });

  it('shows one row per thread, with all its asks', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Porch' });
    const u = svc.resolve({ new: 'Attic' });
    svc.raise('lead', t.id, question('Which wood?'));
    svc.raise('lead', t.id, question('Which stain?'));
    const theirs = svc.raise('Madea', t.id, question('Screws or nails?'));
    svc.raise('lead', u.id, question('Insulate?'));
    const rows = svc.waiting();
    expect(rows).toHaveLength(2);
    const porch = rows.find((r) => r.kind === 'thread' && r.summary.thread.id === t.id);
    expect(porch?.kind === 'thread' && porch.summary.asks.map((a) => a.waitsOn)).toEqual([
      'papa',
      'papa',
      'majordomo',
    ]);
    expect(porch?.kind === 'thread' && porch.summary.asks.at(-1)?.id).toBe(theirs.id);
  });

  it('lists a thread as waiting exactly when it waits on the person, as the rooms read it', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Porch', room: 'yard' });
    const u = svc.resolve({ new: 'Attic', room: 'loft' });
    const v = svc.resolve({ new: 'Shed', room: 'barn' });
    svc.raise('lead', t.id, question('Which wood?'));
    svc.raise('Madea', u.id, question('Screws or nails?'));
    svc.raise('lead', v.id, question('Insulate?'));
    const waiting = svc.waiting().flatMap((r) => (r.kind === 'thread' ? [r.summary.thread.id] : []));
    expect([...waiting].sort()).toEqual(
      svc
        .summaries()
        .filter(waitsOnPapa)
        .map((s) => s.thread.id)
        .sort(),
    );
    expect(waiting).toEqual([t.id, v.id]);
    expect([...roomsWaiting(svc.summaries())].sort()).toEqual(['barn', 'yard']);
  });

  it('works out late prompts', () => {
    const { peers } = fakeThreadPeers({
      isLive: (a) => a.kind === 'permission' && a.requestId === 'live',
    });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Roof' });
    const live = svc.raise('Madea', t.id, prompt('live'));
    const gone = svc.raise('Madea', t.id, prompt('gone'));
    expect(live.late).toBeUndefined();
    expect(gone.late).toBe(true);
  });

  it("opens an answered ask again when its answer never went, with the person's words to put back", async () => {
    const { svc, messages } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Roof' });
    const q = svc.raise('lead', t.id, question('Tiles?'));
    await svc.answer(q.id, 'Slate');
    const [m] = [...messages.values()];
    expect(svc.openAsks()).toEqual([]);
    // As AgentManager.markUnsent leaves it: the app closed while it waited in the queue.
    messages.set(m!.id, {
      ...m!,
      role: 'system',
      body: { type: 'note', text: 'Slate', unsent: { reason: 'The app closed' } },
    });
    const changed = vi.fn();
    svc.onChange(changed);
    svc.neverWent(m!.id);
    expect(changed).toHaveBeenCalledWith([m!.id], [t.id]);
    const [open] = svc.openAsks();
    expect(open).toMatchObject({
      id: q.id,
      unsent: { text: 'Slate', reason: 'The app closed', createdAt: m!.createdAt },
    });
    expect(open).not.toHaveProperty('answer');
    // Answered again, and that went: nothing to put back.
    await svc.answer(q.id, 'Clay');
    expect(svc.history(t.id).asks[0]).toMatchObject({ answer: 'Clay', resolvedAt: expect.any(Number) });
    expect(svc.history(t.id).asks[0]).not.toHaveProperty('unsent');
  });

  it("keeps an ask closed when its answer never went but a later one of the person's did", async () => {
    const { svc, messages } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Roof' });
    const q = svc.raise('lead', t.id, question('Tiles?'));
    await svc.answer(q.id, 'Slate');
    const [m] = [...messages.values()];
    svc.settle('later', [q.id]);
    messages.set(m!.id, {
      ...m!,
      role: 'system',
      body: { type: 'note', text: 'Slate', unsent: { reason: 'The app closed' } },
    });
    svc.neverWent(m!.id);
    expect(svc.openAsks()).toEqual([]);
  });

  it('answers an agent: sent first, then closed everywhere with the answer kept', async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Well' });
    const q = svc.raise('Madea', t.id, question('Deep or shallow?'));
    svc.asked('m1', [q.id]);
    await svc.answer(q.id, 'Deep');
    expect(sent.toAgent.map((s) => [s.ask.id, s.answer])).toEqual([[q.id, 'Deep']]);
    expect(svc.openAsks()).toEqual([]);
    expect(svc.waiting()).toEqual([]);
    expect(svc.summaries().find((s) => s.thread.id === t.id)?.asks ?? []).toEqual([]);
    expect(svc.history(t.id).asks[0]).toMatchObject({ answer: 'Deep', resolvedAt: expect.any(Number) });
    await expect(svc.answer(q.id, 'Again')).rejects.toThrow();
  });

  it("answers the majordomo's ask with a message linked as its answer", async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Fence' });
    const q = svc.raise('lead', t.id, question('Oak or pine?'));
    await svc.answer(q.id, ['Oak']);
    expect(sent.toMajordomo).toEqual([{ text: 'Oak', threadId: t.id, answering: q.id }]);
    const h = svc.history(t.id);
    expect(h.entries.map((e) => [e.role, e.askIds])).toEqual([['answers', [q.id]]]);
    expect(h.asks[0]).toMatchObject({ answer: 'Oak' });
  });

  it("keeps an ask open if its answer couldn't go", async () => {
    const { peers } = fakeThreadPeers({
      toAgent: async () => {
        throw new Error('The agent is gone.');
      },
      toMajordomo: async () => {
        throw new Error('The majordomo is gone.');
      },
    });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Barn' });
    const theirs = svc.raise('Madea', t.id, question('Red?'));
    const mine = svc.raise('lead', t.id, question('Big?'));
    await expect(svc.answer(theirs.id, 'Yes')).rejects.toThrow('gone');
    await expect(svc.answer(mine.id, 'Yes')).rejects.toThrow('gone');
    expect(svc.openAsks().map((a) => a.id)).toEqual([theirs.id, mine.id]);
    expect(svc.history(t.id).entries).toEqual([]);
  });

  it("relays the person's words to an agent, linking the message they're from", async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc, messages } = make(peers);
    const t = svc.resolve({ new: 'Path' });
    const q = svc.raise('Madea', t.id, question('Gravel or slabs?'));
    messages.set('p1', said('p1', 'lead', 'Slabs, and the path too', 50, 'user'));
    svc.place('p1', [{ threadId: t.id, part: [0, 5] }]);
    await svc.relay(q.id, 'Slabs', 'p1');
    expect(sent.toAgent.map((s) => s.answer)).toEqual(['Slabs']);
    const h = svc.history(t.id);
    expect(h.entries).toMatchObject([{ role: 'settles', askIds: [q.id], part: [0, 5] }]);
    expect(h.asks[0]).toMatchObject({ answer: 'Slabs', resolvedAt: expect.any(Number) });
  });

  it('settles a decision whose hand-out ended, and leaves the rest', () => {
    const ended = new Set<string>();
    const { peers } = fakeThreadPeers({
      settled: (a) => a.kind === 'question' && !!a.settle?.handOut && ended.has(a.settle.handOut),
    });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Kiln' });
    const room = { id: 'yard', name: 'Yard' };
    const d = svc.raise('lead', t.id, { ...question('Merge it?'), settle: { room, handOut: 'h1' } });
    const other = svc.raise('lead', t.id, { ...question('Fire it?'), settle: { room, handOut: 'h2' } });
    const changed = vi.fn();
    svc.onChange(changed);
    svc.settleMoot();
    expect(changed).not.toHaveBeenCalled();
    ended.add('h1');
    svc.settleMoot();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(svc.openAsks().map((a) => a.id)).toEqual([other.id]);
    expect(svc.history(t.id).asks.find((a) => a.id === d.id)?.resolvedAt).not.toBeNull();
  });

  it('keeps a crew offer that settles, by itself or by the person’s words, so it isn’t offered again', () => {
    const gone = new Set<string>();
    const { svc } = make(fakeThreadPeers({ settled: (a) => gone.has(a.id) }).peers);
    const a = svc.raise(APP_SENDER, svc.crew('yard').id, { kind: 'crew', agentIds: ['Madea'] });
    const b = svc.raise(APP_SENDER, svc.crew('shed').id, { kind: 'crew', agentIds: ['Otto'] });
    gone.add(a.id);
    svc.settleMoot();
    svc.settle('m1', [b.id]);
    const kept = (id: string, room: string) => svc.history(svc.crew(room).id).asks.find((x) => x.id === id);
    expect(kept(a.id, 'yard')).toMatchObject({ kept: true, resolvedAt: expect.any(Number) });
    expect(kept(b.id, 'shed')).toMatchObject({ kept: true, resolvedAt: expect.any(Number) });
  });

  it('opens again what a message that never went settled, unless something else closed it too', async () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Cellar' });
    const [a, b, c] = ['Seal it?', 'Vent it?', 'Drain it?'].map((q) => svc.raise('lead', t.id, question(q)));
    const w = svc.raise('Madea', t.id, question('Stack it?'));
    const yard = svc.crew('yard').id;
    const crew = svc.raise(APP_SENDER, yard, { kind: 'crew', agentIds: ['Madea'] });
    svc.settle('p2', [b!.id]);
    svc.settle('p1', [a!.id, b!.id, crew.id]);
    await svc.relay(w.id, 'Yes', 'p1');
    const changed = vi.fn();
    svc.onChange(changed);
    svc.neverWent('p1');
    expect(changed).toHaveBeenCalledWith(['p1'], expect.arrayContaining([t.id, yard]));
    // b was settled by p2 too, w answered: they stay closed.
    expect(
      svc
        .openAsks()
        .map((x) => x.id)
        .sort(),
    ).toEqual([a!.id, c!.id, crew.id].sort());
    // Not kept any more: the person hasn't chosen.
    expect(svc.history(yard).asks.find((x) => x.id === crew.id)).not.toHaveProperty('kept');
    changed.mockClear();
    svc.neverWent('p3');
    expect(changed).not.toHaveBeenCalled();
  });

  it('lists the rows oldest first, as a thread’s history runs, so what’s new comes in at the bottom (ME-204)', () => {
    let error: { messageId: string; message: string; at: number } | null = null;
    const { svc } = make(fakeThreadPeers({ lastError: () => error }).peers);
    const t = svc.resolve({ new: 'Porch' });
    const u = svc.resolve({ new: 'Attic' });
    svc.raise('lead', t.id, question('Which wood?'));
    svc.raise('lead', u.id, question('Insulate?'));
    const ids = () =>
      svc.waiting().map((r) => (r.kind === 'thread' ? r.summary.thread.id : r.error.messageId));
    expect(ids()).toEqual([t.id, u.id]);
    // Each by since when it's waited, the time its row shows: a newer ask joins its row, where it is.
    const later = svc.raise('lead', t.id, question('Which stain?'));
    expect(ids()).toEqual([t.id, u.id]);
    const since = (id: string) =>
      svc
        .waiting()
        .flatMap((r) =>
          r.kind === 'thread' && r.summary.thread.id === id ? [waitingSince(r.summary)] : [],
        )[0];
    expect(since(t.id)).toBeLessThan(later.createdAt);
    expect(since(t.id)).toBeLessThanOrEqual(since(u.id)!);
    // The majordomo's error comes in at its time, after what came before it.
    error = { messageId: 'e1', message: 'Overloaded', at: Date.now() + 1000 };
    expect(ids()).toEqual([t.id, u.id, 'e1']);
  });

  it("shows the majordomo's error in its place by time, until it's dismissed", () => {
    let dismissed: string | null = null;
    const { peers } = fakeThreadPeers({
      lastError: () => (dismissed === 'e1' ? null : { messageId: 'e1', message: 'Overloaded', at: 9 }),
      dismissError: (id) => {
        dismissed = id;
      },
    });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Gutter' });
    svc.raise('lead', t.id, question('Clear it?'));
    expect(svc.waiting().map((r) => r.kind)).toEqual(['error', 'thread']);
    expect(svc.waiting()[0]).toEqual({
      kind: 'error',
      error: { agentId: 'lead', messageId: 'e1', message: 'Overloaded', at: 9 },
    });
    const changed = vi.fn();
    svc.onChange(changed);
    svc.dismissError('e1');
    expect(changed).toHaveBeenCalled();
    expect(svc.waiting().map((r) => r.kind)).toEqual(['thread']);
  });

  it('closes a prompt answered in its chat by its requestId', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Drain' });
    const p = svc.raise('Madea', t.id, prompt('r9'));
    const q = svc.raise('Madea', t.id, question('Which pipe?'));
    const changed = vi.fn();
    svc.onChange(changed);
    svc.closePrompt('r8');
    expect(changed).not.toHaveBeenCalled();
    svc.closePrompt('r9');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(svc.openAsks().map((a) => a.id)).toEqual([q.id]);
    expect(svc.history(t.id).asks.find((a) => a.id === p.id)?.resolvedAt).not.toBeNull();
  });

  it("dismisses a crew offer as kept, and won't dismiss a live prompt", () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.crew('yard');
    const crew = svc.raise('Madea', t.id, { kind: 'crew', agentIds: ['Madea', 'Madeb'] });
    const p = svc.raise('Madea', t.id, prompt('r1'));
    svc.dismiss(crew.id);
    expect(svc.history(t.id).asks.find((a) => a.id === crew.id)).toMatchObject({ kept: true });
    expect(() => svc.dismiss(p.id)).toThrow();
    expect(() => svc.dismiss(crew.id)).toThrow();
    expect(() => svc.dismiss('nope')).toThrow();
  });

  it('tells each change, for every write, with the messages whose links it changed', async () => {
    const { svc, messages } = make(fakeThreadPeers().peers);
    const changed = vi.fn<(ids: string[]) => void>();
    svc.onChange(changed);
    /** What each call the write made was told. */
    const told = async (write: () => unknown) => {
      changed.mockClear();
      await write();
      return changed.mock.calls.map(([ids]) => ids);
    };
    const t = svc.resolve({ new: 'Mill' });
    const u = svc.resolve({ new: 'Weir' });
    expect(changed.mock.calls).toEqual([
      [[], [t.id]],
      [[], [u.id]],
    ]);
    messages.set('p1', said('p1', 'lead', 'Both', 10, 'user'));
    let q!: AskRow;
    expect(await told(() => (q = svc.raise('Madea', t.id, question('Wheel?'))))).toEqual([[]]);
    expect(await told(() => svc.asked('m1', [q.id]))).toEqual([['m1']]);
    expect(await told(() => svc.place('p1', [{ threadId: t.id }]))).toEqual([['p1']]);
    expect(await told(() => svc.move('p1', t.id, u.id))).toEqual([['p1']]);
    expect(await told(() => svc.fold(['r1', 'r2'], 'm1'))).toEqual([['r1', 'r2']]);
    expect(await told(() => svc.reply(t.id, 'Go on'))).toEqual([['sent-1']]);
    // Each answer is told twice: as it goes (in hand), and as it closes.
    expect(await told(() => svc.answer(q.id, 'Yes'))).toEqual([[], []]);
    const r = svc.raise('lead', t.id, question('Sluice?'));
    expect(await told(() => svc.answer(r.id, 'No'))).toEqual([[], ['sent-2']]);
    const v = svc.raise('lead', t.id, question('Leat?'));
    expect(await told(() => svc.settle('p1', [v.id]))).toEqual([['p1']]);
    const w = svc.raise('Madea', t.id, question('Spillway?'));
    expect(await told(() => svc.relay(w.id, 'Yes', 'p1'))).toEqual([[], ['p1']]);
    const s = svc.raise('lead', t.id, question('Race?'));
    expect(await told(() => svc.dismiss(s.id))).toEqual([[]]);
    expect(await told(() => svc.dismissError('e1'))).toEqual([[]]);

    const gone = vi.fn();
    svc.onChange(gone)();
    expect(await told(() => svc.resolve({ new: 'Pond' }))).toEqual([[]]);
    expect(gone).not.toHaveBeenCalled();
  });

  it('tells which threads each change changed, where it was too, or that any may have', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Barn' });
    const u = svc.resolve({ new: 'Byre' });
    const changed = vi.fn<(ids: string[], threadIds: string[] | null) => void>();
    svc.onChange(changed);
    const told = (write: () => unknown) => {
      changed.mockClear();
      write();
      return changed.mock.calls.map(([, threadIds]) => threadIds && [...threadIds].sort());
    };
    const q = svc.raise('lead', u.id, question('Roof it?'));
    expect(told(() => svc.place('m1', [{ threadId: t.id }]))).toEqual([[t.id]]);
    // An ask's message is in the ask's thread; one folded under it, in that message's.
    expect(told(() => svc.asked('m1', [q.id]))).toEqual([[t.id, u.id].sort()]);
    expect(told(() => svc.fold(['r1'], 'm1'))).toEqual([[t.id, u.id].sort()]);
    // Moved, the thread it left changed too.
    svc.place('p1', [{ threadId: t.id }]);
    const w = svc.resolve({ new: 'Loft' });
    expect(told(() => svc.move('p1', t.id, w.id))).toEqual([[t.id, w.id].sort()]);
    expect(told(() => svc.dismissError('e1'))).toEqual([[]]);
    expect(told(() => svc.roomRemoved())).toEqual([null]);
    // Cut off, a prompt's thread changed (it's late now), though nothing closed.
    svc.raise('agent-1', t.id, prompt('cut'));
    expect(told(() => svc.promptCut('cut'))).toEqual([[t.id]]);
    expect(told(() => svc.promptCut('gone'))).toEqual([]);
  });

  it('tells where each message sits: its threads, strongest role, asks and what it is folded under', () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Orchard' });
    const u = svc.resolve({ new: 'Vineyard' });
    const q = svc.raise('lead', u.id, question('Prune now?'));
    svc.place('p1', [{ threadId: t.id }]);
    svc.place('m1', [{ threadId: t.id }]);
    svc.asked('m1', [q.id]);
    svc.settle('p1', [q.id]);
    svc.fold(['r1'], 'm1');
    expect(svc.messageThreads(['p1', 'm1', 'r1', 'none'])).toEqual([
      { messageId: 'p1', threadIds: [t.id, u.id], role: 'settles', askIds: [q.id], under: null },
      { messageId: 'm1', threadIds: [t.id, u.id], role: 'asks', askIds: [q.id], under: null },
      { messageId: 'r1', threadIds: [], role: 'details', askIds: [], under: 'm1' },
    ]);
  });

  it("won't send a second answer while the first is on its way, nor settle, withdraw, narrow or dismiss it meanwhile", async () => {
    let release!: () => void;
    // Moot only once its answer is on its way: one already moot isn't answered at all.
    let moot = false;
    const { peers, sent } = fakeThreadPeers({
      toAgent: (ask, answer) =>
        new Promise<void>((r) => {
          sent.toAgent.push({ ask, answer });
          release = r;
        }),
      settled: () => moot,
    });
    const { svc } = make(peers);
    const t = svc.resolve({ new: 'Stile' });
    const q = svc.raise('Madea', t.id, question('Wood?'));
    const first = svc.answer(q.id, 'Oak');
    moot = true;
    await expect(svc.answer(q.id, 'Ash')).rejects.toThrow('on its way');
    expect(() => svc.withdraw(q.id)).toThrow('on its way');
    expect(() => svc.update(q.id, question('Wood or stone?'))).toThrow('on its way');
    expect(() => svc.dismiss(q.id)).toThrow('on its way');
    expect(() => svc.settle('m-other', [q.id])).toThrow('on its way');
    expect(svc.history(t.id).asks[0]?.resolvedAt).toBeNull();
    svc.settleMoot();
    expect(svc.openAsks().map((a) => a.id)).toEqual([q.id]);
    release();
    await first;
    expect(sent.toAgent.map((s) => s.answer)).toEqual(['Oak']);
    expect(svc.history(t.id).asks[0]).toMatchObject({ answer: 'Oak' });
  });

  it("won't relay to the majordomo's own ask, nor answer a crew offer", async () => {
    const { svc } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Loft' });
    const mine = svc.raise('lead', t.id, question('Ladder?'));
    const crew = svc.raise('Madea', svc.crew('loft').id, { kind: 'crew', agentIds: ['Madea'] });
    await expect(svc.relay(mine.id, 'Yes', 'p1')).rejects.toThrow();
    await expect(svc.answer(crew.id, 'Archive')).rejects.toThrow();
    expect(svc.openAsks()).toHaveLength(2);
  });

  it("takes what still names a thread merged into its issue's (an open view, a reply on its way) to that one", async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc, messages } = make(peers);
    const plan = svc.resolve({ new: 'Fence plan' });
    messages.set('p1', said('p1', 'lead', 'Oak posts', 100, 'user'));
    svc.place('p1', [{ threadId: plan.id }]);
    const issued = svc.resolve({ issueId: 'SAMPLE-7' });
    svc.setIssue(plan.id, { id: 'SAMPLE-7', title: 'Mend the fence', url: '' });

    expect(svc.get(plan.id)?.id).toBe(issued.id);
    expect(svc.history(plan.id).thread.id).toBe(issued.id);
    expect(svc.history(plan.id).entries.map((e) => e.message.id)).toEqual(['p1']);
    await svc.reply(plan.id, 'Pine, after all');
    expect(sent.toMajordomo.at(-1)).toMatchObject({ text: 'Pine, after all', threadId: issued.id });
    const q = svc.raise('Madea', plan.id, question('How tall?'));
    expect(q.threadId).toBe(issued.id);
    expect(svc.openAsks({ threadId: plan.id }).map((a) => a.id)).toEqual([q.id]);
    messages.set('m1', said('m1', 'lead', 'Six feet.', 200, 'assistant'));
    svc.place('m1', [{ threadId: plan.id }]);
    expect(svc.history(issued.id).entries.map((e) => e.message.id)).toContain('m1');
  });

  it("still takes a merged thread's id to the one it went into once the app restarts, and the words placed in it with it", async () => {
    const { peers, sent } = fakeThreadPeers();
    const { svc, messages } = make(peers);
    const plan = svc.resolve({ new: 'Fence plan' });
    messages.set('p1', said('p1', 'lead', 'Oak posts, and paint the shed', 100, 'user'));
    svc.place('p1', [{ threadId: plan.id, part: [0, 9] }]);
    const issued = svc.resolve({ issueId: 'SAMPLE-7' });
    svc.setIssue(plan.id, { id: 'SAMPLE-7', title: 'Mend the fence', url: '' });

    // A new service over the same repos is the app after a restart: nothing it held is left.
    const { threads, asks, links } = svc as TestThreads;
    const after = testThreads(peers, {
      threads,
      asks,
      links,
      messages: (ids) => ids.flatMap((id) => messages.get(id) ?? []),
    });
    expect(after.get(plan.id)?.id).toBe(issued.id);
    expect(after.history(plan.id).entries.map((e) => [e.message.id, e.part])).toEqual([['p1', [0, 9]]]);
    await after.reply(plan.id, 'Pine, after all');
    expect(sent.toMajordomo.at(-1)).toMatchObject({ threadId: issued.id });
    expect(after.raise('Madea', plan.id, question('How tall?')).threadId).toBe(issued.id);
  });

  it("gives each thread its latest message and when it last moved, newest first, with reports under the majordomo's", () => {
    const { svc, messages } = make(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Orchard' });
    const u = svc.resolve({ new: 'Vineyard' });
    svc.resolve({ new: 'Empty' });
    messages.set('p1', said('p1', 'lead', 'Plant apples, and check the vines', 100, 'user'));
    messages.set('m1', said('m1', 'lead', 'Apples are in.', 200, 'assistant'));
    messages.set('r1', said('r1', 'Madea', 'Planted twelve apple trees.', 150, 'assistant'));
    svc.place('p1', [
      { threadId: t.id, part: [0, 12] },
      { threadId: u.id, part: [18, 32] },
    ]);
    svc.place('m1', [{ threadId: t.id }]);
    svc.fold(['r1'], 'm1');

    const list = svc.summaries();
    expect(list.map((s) => s.thread.id)).toEqual([t.id, u.id]);
    expect(list[0]?.latest).toEqual({ messageId: 'm1', text: 'Apples are in.', at: 200, from: 'majordomo' });
    expect(list[1]?.latest).toEqual({
      messageId: 'p1',
      text: 'Plant apples, and check the vines',
      at: 100,
      from: 'person',
    });
    expect(list[0]!.lastAt).toBeGreaterThan(list[1]!.lastAt);

    const h = svc.history(t.id);
    expect(h.entries.map((e) => [e.message.id, e.role, e.part, e.details.map((d) => d.id)])).toEqual([
      ['p1', 'in', [0, 12], []],
      ['m1', 'in', null, ['r1']],
    ]);
    expect(svc.history(u.id).entries.map((e) => [e.message.id, e.part])).toEqual([['p1', [18, 32]]]);
  });

  it("works out an issue thread's title and room from the issue", () => {
    const { peers } = fakeThreadPeers({
      issues: () => ({
        issue: (id) =>
          id === 'SAMPLE-3' ? { id, title: 'Mend the stile', url: 'https://example.com/3' } : undefined,
        roomOf: (id) => (id === 'SAMPLE-3' ? 'yard' : null),
      }),
    });
    const { svc } = make(peers);
    const t = svc.resolve({ issueId: 'SAMPLE-3' });
    expect(t).toMatchObject({ title: 'Mend the stile', roomId: 'yard', issue: { id: 'SAMPLE-3' } });
    expect(svc.get(t.id)).toEqual(t);
    expect(svc.resolve({ issueId: 'SAMPLE-3' }).id).toBe(t.id);
    expect(svc.resolve({ id: t.id })).toEqual(t);
    expect(() => svc.resolve({ id: 'nope' })).toThrow();
    expect(svc.resolve({ new: 'Loose', room: 'loft' })).toMatchObject({
      title: 'Loose',
      roomId: 'loft',
      issue: null,
    });
  });
});

describe('ThreadService', () => {
  it('keeps one ask for an equal payload read back in another order', () => {
    const { svc } = sqlite(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Bench' });
    const q = svc.raise('Madea', t.id, { kind: 'question', question: 'Teak?', options: ['Yes', 'No'] });
    const again = svc.raise('Madea', t.id, {
      options: ['Yes', 'No'],
      question: 'Teak?',
      kind: 'question',
      settle: undefined,
    });
    expect(again.id).toBe(q.id);
    expect(
      svc.raise('Madea', t.id, { kind: 'question', question: 'Teak?', options: ['No', 'Yes'] }).id,
    ).not.toBe(q.id);
  });

  it("checks what it's told to link exists before writing any of it", () => {
    const { svc } = sqlite(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Gate' });
    const q = svc.raise('Madea', t.id, question('Latch?'));
    expect(() => svc.asked('m1', [q.id, 'nope'])).toThrow();
    expect(svc.openAsks()[0]?.waitsOn).toBe('majordomo');
    expect(() => svc.place('m1', [{ threadId: t.id }, { threadId: 'nope' }])).toThrow();
    expect(() => svc.raise('Madea', 'nope', question('Hinge?'))).toThrow();
    expect(() => svc.move('m1', t.id, 'nope')).toThrow();
    expect(() => svc.move('m1', t.id, t.id)).not.toThrow();
  });

  it('keeps the person’s words about a thread as they move to another', () => {
    const { svc, messages } = sqlite(fakeThreadPeers().peers);
    const t = svc.resolve({ new: 'Pump' });
    const u = svc.resolve({ new: 'Tank' });
    messages.set('p1', said('p1', 'lead', 'Fix the tank', 10, 'user'));
    svc.place('p1', [{ threadId: t.id, part: [0, 12] }]);
    svc.move('p1', t.id, u.id);
    expect(svc.history(t.id).entries).toEqual([]);
    expect(svc.history(u.id).entries.map((e) => [e.message.id, e.part])).toEqual([['p1', [0, 12]]]);
    expect(() => svc.move('p1', t.id, u.id)).toThrow();
  });
});
