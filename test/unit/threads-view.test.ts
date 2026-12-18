import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, MessageBody } from '../../src/shared/models';
import type { Ask, MessageThreads, ThreadHistory, ThreadSummary } from '../../src/shared/threads';
import { repliedByThreads, repliedInThread } from '../../src/shared/replied';
import {
  chatSaid,
  foldDetails,
  historyRows,
  splitPart,
  threadHeaders,
  withLinks,
  type ChatThreading,
} from '../../src/renderer/threads/threading';

type Renderer = {
  view: typeof import('../../src/renderer/threads/ThreadView');
  parts: typeof import('../../src/renderer/threads/ThreadParts');
  threads: typeof import('../../src/renderer/store/threads');
  chat: typeof import('../../src/renderer/store/chat');
  viewStore: typeof import('../../src/renderer/store/view');
  bridge: typeof import('../../src/renderer/store/bridge');
  agents: typeof import('../../src/renderer/store/agents');
  app: typeof import('../../src/renderer/store/app');
  drafts: typeof import('../../src/renderer/store/drafts');
};
const invoke = vi.fn();
const stored = new Map<string, string>();

// Loaded as the file is, not in a hook: under a full run's load, loading the renderer's views can
// outlast a hook's timeout, and collecting a file has none.
// The renderer reads the preload API, and local storage for drafts, as it loads.
vi.stubGlobal('window', { estate: { invoke } });
vi.stubGlobal('localStorage', {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
});
const r: Renderer = {
  view: await import('../../src/renderer/threads/ThreadView'),
  parts: await import('../../src/renderer/threads/ThreadParts'),
  threads: await import('../../src/renderer/store/threads'),
  chat: await import('../../src/renderer/store/chat'),
  viewStore: await import('../../src/renderer/store/view'),
  bridge: await import('../../src/renderer/store/bridge'),
  agents: await import('../../src/renderer/store/agents'),
  app: await import('../../src/renderer/store/app'),
  drafts: await import('../../src/renderer/store/drafts'),
};
afterAll(() => vi.unstubAllGlobals());

const msg = (id: string, body: MessageBody, createdAt: number): ChatMessage => ({
  id,
  agentId: 'lead',
  role: body.type === 'user' ? 'user' : 'assistant',
  body,
  createdAt,
});
const person = (id: string, text: string, at: number) => msg(id, { type: 'user', text }, at);
const majordomo = (id: string, text: string, at: number) => msg(id, { type: 'assistant', text }, at);
const report = (id: string, from: string, text: string, at: number) =>
  msg(id, { type: 'user', text, from }, at);

const ask = (id: string, over: Partial<Ask> = {}): Ask =>
  ({
    kind: 'question',
    question: `Which porch, ${id}?`,
    id,
    agentId: 'lead',
    threadId: 'porch',
    createdAt: 1,
    resolvedAt: null,
    waitsOn: 'papa',
    ...over,
  }) as Ask;

const porch = { id: 'porch', issue: null, title: 'Paint the porch', roomId: null, createdAt: 0 };

const history: ThreadHistory = {
  thread: porch,
  entries: [
    {
      message: person('p1', 'Paint the porch green. Also fix the gate.', 10),
      role: 'in',
      askIds: [],
      part: [0, 22],
      details: [],
    },
    {
      message: majordomo('m1', 'Pip says green is done: [see it](http://localhost:4322/?flat&tabs=a)', 20),
      role: 'in',
      askIds: [],
      part: null,
      details: [report('r1', 'Pip', 'Painted the porch green, two coats.', 15)],
    },
    {
      message: majordomo('m2', 'Gloss or matte?', 30),
      role: 'asks',
      askIds: ['a-open', 'a-done'],
      part: null,
      details: [],
    },
    { message: person('p2', 'Matte', 40), role: 'answers', askIds: ['a-done'], part: null, details: [] },
  ],
  asks: [
    ask('a-open', { question: 'Which brush?', createdAt: 25 }),
    ask('a-done', {
      question: 'Gloss or matte?',
      createdAt: 25,
      resolvedAt: 40,
      answer: 'Matte',
    } as Partial<Ask>),
    ask('a-agent', { question: 'Sand first?', agentId: 'Pip', createdAt: 12, waitsOn: 'majordomo' }),
  ],
};

/** Rendered on a server, as here, a store's hooks give its first state. */
const seedThreads = (threads: ThreadSummary[]) =>
  Object.assign(r.threads.useThreads.getInitialState(), { threads });

describe('a thread’s history', () => {
  beforeEach(() => seedThreads([]));

  const html = () => renderToStaticMarkup(createElement(r.view.ThreadHistoryView, { history }));

  it('shows its messages oldest first, the newest at the bottom', () => {
    const order = [...html().matchAll(/data-msg="([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['p1', 'm1', 'm2', 'p2']);
  });

  it('marks the person’s words about this thread in a message about several', () => {
    expect(html()).toContain(
      '<div class="msg msg-user thread-parts"><mark class="thread-part">Paint the porch green.</mark>',
    );
    expect(html()).toContain('<span class="thread-aside"> Also fix the gate.</span>');
  });

  it('folds the reports under the majordomo’s message, closed', () => {
    const h = html();
    expect(h).toMatch(/<details class="thread-details"><summary>Details/);
    expect(h).not.toMatch(/<details[^>]*open/);
    expect(h.indexOf('thread-details')).toBeGreaterThan(h.indexOf('data-msg="m1"'));
  });

  it('shows each ask inline with its answer, under the message that asked it', () => {
    const h = html();
    const asked = h.indexOf('data-msg="m2"');
    expect(h.indexOf('Which brush?')).toBeGreaterThan(asked);
    expect(h).toMatch(/Which brush\?<span class="waiting-mark">Waits on you<\/span>/);
    // Answered by the person's message in the thread, which says what: the ask doesn't repeat it.
    expect(h).toContain('Answering: Gloss or matte?');
    expect(h).toContain('Gloss or matte?<span class="hint">Answered</span>');
    expect(h).not.toContain('Answered: Matte');
    // An agent's ask still with the majordomo, where it was raised: after p1 (10), before m1 (20).
    expect(h.indexOf('Sand first?')).toBeGreaterThan(h.indexOf('data-msg="p1"'));
    expect(h.indexOf('Sand first?')).toBeLessThan(h.indexOf('data-msg="m1"'));
    expect(h).toContain('Waits on the majordomo');
  });

  it('answers an ask that waits on the person right there, as Needs-you does', () => {
    Object.assign(r.agents.useAgents.getInitialState(), {
      agents: [{ id: 'lead', role: 'lead', name: 'Majordomo' } as never],
      loaded: true,
    });
    const live = ask('a-open', { question: 'Which brush?', options: ['Wide', 'Narrow'] } as Partial<Ask>);
    seedThreads([{ thread: porch, asks: [live], latest: null, lastAt: 1 }]);
    const h = html();
    expect(h).toContain('<span class="waiting-mark">Waits on you</span>');
    expect(h).toMatch(/<form class="question"[^>]*>.*Wide.*Narrow/s);
    // Closed meanwhile: the history's copy shows, with nothing to answer.
    seedThreads([]);
    expect(html()).not.toContain('<form class="question"');
    Object.assign(r.agents.useAgents.getInitialState(), { agents: [], loaded: false });
  });

  it('shows its replies waiting in the majordomo’s queue, each to take back, and no one else’s', () => {
    Object.assign(r.agents.useAgents.getInitialState(), {
      agents: [{ id: 'lead', role: 'lead', name: 'Majordomo' } as never],
    });
    const queued = (id: string, text: string, inThread?: string) => ({
      id,
      text,
      from: null,
      queuedAt: 1,
      ...(inThread ? { inThread } : {}),
    });
    Object.assign(r.chat.useChat.getInitialState(), {
      queued: {
        lead: [
          queued('q1', 'Two coats, then', 'porch'),
          queued('q2', 'Fix the latch too', 'gate'),
          queued('q3', 'And lunch?'),
        ],
      },
    });
    const h = html();
    expect(h).toContain('aria-label="Queued for the majordomo"');
    expect(h).toContain('Two coats, then');
    expect(h).not.toContain('Fix the latch too');
    expect(h).not.toContain('And lunch?');
    expect(h).toContain('aria-label="Take it back to edit"');
    Object.assign(r.chat.useChat.getInitialState(), { queued: {} });
    Object.assign(r.agents.useAgents.getInitialState(), { agents: [] });
    expect(html()).not.toContain('Queued for the majordomo');
  });

  it('keeps links clickable, localhost with a query too (ME-158)', () => {
    expect(html()).toContain('<a href="http://localhost:4322/?flat&amp;tabs=a" target="_blank"');
  });

  it('has a reply box, and a Move to… only once there’s another thread', () => {
    expect(html()).toContain('aria-label="Write in this thread"');
    expect(html()).not.toContain('Move to…');
    seedThreads([
      { thread: { ...porch, id: 'gate', title: 'Fix the gate' }, asks: [], latest: null, lastAt: 1 },
    ]);
    expect(html()).toContain('<option value="gate">Fix the gate</option>');
  });
});

describe('history rows', () => {
  it('puts each ask once, under the first message that asked it', () => {
    const rows = historyRows(history);
    expect(rows.map((x) => (x.kind === 'ask' ? `ask:${x.ask.id}` : x.entry.message.id))).toEqual([
      'p1',
      'ask:a-agent',
      'm1',
      'm2',
      'p2',
    ]);
    const m2 = rows.find((x) => x.kind === 'entry' && x.entry.message.id === 'm2');
    expect(m2?.kind === 'entry' && m2.asks.map((a) => a.id)).toEqual(['a-open', 'a-done']);
  });

  it('splits only a part that isn’t the whole message', () => {
    expect(splitPart('Hello', [0, 5])).toBeNull();
    expect(splitPart('Hello', null)).toBeNull();
    expect(splitPart('Hello there', [6, 99])).toEqual({ before: 'Hello ', part: 'there', after: '' });
  });
});

const link = (messageId: string, over: Partial<MessageThreads> = {}): MessageThreads => ({
  messageId,
  threadIds: [],
  role: 'in',
  askIds: [],
  under: null,
  ...over,
});

describe('the majordomo’s chat by threads', () => {
  const messages = [
    person('p1', 'Porch green, and the gate', 1),
    report('r1', 'Pip', 'Porch painted', 2),
    majordomo('m1', 'The porch is green', 3),
    majordomo('m2', 'And it dried', 4),
    majordomo('m3', 'The gate needs a hinge', 5),
    report('r2', 'Moss', 'Gate report', 6),
    majordomo('m4', 'Back to the porch', 7),
    person('p2', 'Thanks', 8),
    majordomo('m5', 'More on the porch', 9),
  ];
  const threading: ChatThreading = withLinks({}, [
    link('p1', { threadIds: ['porch', 'gate'] }),
    link('r1', { role: 'details', under: 'm1' }),
    link('m1', { threadIds: ['porch'] }),
    link('m2', { threadIds: ['porch'] }),
    link('m3', { threadIds: ['gate'] }),
    // Folded under a message that isn't in the chat: it still shows.
    link('r2', { role: 'details', under: 'gone' }),
    link('m4', { threadIds: ['porch'] }),
    link('p2', { threadIds: ['porch', 'gate'] }),
    link('m5', { threadIds: ['porch'] }),
  ]);

  it('hides a report folded under a message it shows, and keeps it as that message’s details', () => {
    const { listed, details } = foldDetails(messages, threading);
    expect(listed.map((m) => m.id)).not.toContain('r1');
    expect(listed.map((m) => m.id)).toContain('r2');
    expect(details.get('m1')?.map((m) => m.id)).toEqual(['r1']);
  });

  it('gives back last time’s arrays when what it folds and lists comes out the same', () => {
    const first = foldDetails(messages, threading);
    // A links change that moves nothing in or out of the details.
    const again = foldDetails(messages, withLinks(threading, [link('m2', { threadIds: ['gate'] })]));
    expect(again.listed).toBe(first.listed);
    expect(again.details.get('m1')).toBe(first.details.get('m1'));
    // A new report folding under m1: the list stays, m1's details are new.
    const r3 = report('r3', 'Madea', 'Done too', 3);
    const grown = foldDetails(
      [...messages, r3],
      withLinks(threading, [link('r3', { role: 'details', under: 'm1' })]),
    );
    expect(grown.listed).toBe(first.listed);
    expect(grown.details.get('m1')?.map((m) => m.id)).toEqual(['r1', 'r3']);
    // A new message shown: a new list.
    const m6 = majordomo('m6', 'And the fence', 11);
    expect(foldDetails([...messages, m6], threading).listed).not.toBe(first.listed);
    // Nothing folded (an agent's own chat): the messages as they are.
    expect(foldDetails(messages, {}).listed).toBe(messages);
  });

  it('puts a thread’s tab where a run of its answers starts', () => {
    const { listed } = foldDetails(messages, threading);
    expect([...threadHeaders(listed, threading)]).toEqual([
      ['m1', 'porch'],
      ['m3', 'gate'],
      ['m4', 'porch'],
      // The person's message ends a run.
      ['m5', 'porch'],
    ]);
    // The first drawn starts with a tab, though its run began above.
    expect([...threadHeaders(listed.slice(2), threading)][0]).toEqual(['m2', 'porch']);
  });

  it('greys what the person replied to in its thread, and asks once they’re closed or answered', () => {
    const said = chatSaid(
      [...messages, majordomo('m6', 'Which hinge?', 10), majordomo('m7', 'Brass or steel?', 11)],
      withLinks(threading, [
        link('m6', { role: 'asks', askIds: ['hinge'], threadIds: ['gate'] }),
        link('m7', { role: 'asks', askIds: ['metal'], threadIds: ['gate'] }),
      ]),
    );
    const replied = repliedByThreads(said, (id) => id === 'metal');
    expect([...replied].sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm6']);
  });

  it('drops a message’s links once it has none', () => {
    expect(withLinks(threading, [link('m1')])['m1']).toBeUndefined();
  });
});

describe('replied in one thread', () => {
  it('counts an ask replied once answered after it, and a message once the person wrote later', () => {
    expect([...repliedInThread(history)].sort()).toEqual(['m1']);
  });
});

describe('the bridge', () => {
  const summary = (id: string): ThreadSummary => ({
    thread: { ...porch, id, title: id },
    asks: [],
    latest: null,
    lastAt: 1,
  });

  it('applies threads-changed, and loads again the history that shows', async () => {
    invoke.mockReset();
    invoke.mockResolvedValue({ ...history, entries: [] });
    r.viewStore.useView.getState().showThread('porch');
    r.bridge.handleEvent({ type: 'threads-changed', threads: [summary('porch')], waiting: [] });
    expect(r.threads.useThreads.getState().threads.map((s) => s.thread.id)).toEqual(['porch']);
    expect(invoke).toHaveBeenCalledWith('threads.history', { id: 'porch' });
    await vi.waitFor(() => expect(r.threads.useThreads.getState().histories['porch']?.entries).toEqual([]));
  });

  it('follows the thread showing into the one it was merged into, with what was typed in its box', async () => {
    invoke.mockReset();
    r.drafts.useDrafts.setState({ drafts: {} });
    const { setDraft } = r.drafts.useDrafts.getState();
    setDraft(r.drafts.threadDraftKey('plan'), 'Matte, please');
    setDraft(r.drafts.threadDraftKey('porch'), 'Two coats');
    r.viewStore.useView.getState().showThread('plan');
    // The service answers for the old id with the thread it went into.
    invoke.mockResolvedValue(history);
    r.bridge.handleEvent({ type: 'threads-changed', threads: [summary('porch')], waiting: [] });
    await vi.waitFor(() => expect(r.viewStore.useView.getState().threadId).toBe('porch'));
    expect(r.viewStore.useView.getState().panel).toBe('thread');
    expect(Object.keys(r.threads.useThreads.getState().histories)).not.toContain('plan');
    expect(r.threads.useThreads.getState().histories['porch']).toBe(history);
    const drafts = r.drafts.useDrafts.getState().drafts;
    expect(drafts[r.drafts.threadDraftKey('porch')]).toBe('Two coats\n\nMatte, please');
    expect(drafts[r.drafts.threadDraftKey('plan')]).toBeUndefined();
  });

  it('moves a draft in a thread merged while it didn’t show to the one it went into, keeps one in a thread with nothing yet, and drops one in a thread gone', async () => {
    invoke.mockReset();
    r.viewStore.useView.getState().show('needs-you');
    r.drafts.useDrafts.setState({ drafts: {} });
    const { setDraft } = r.drafts.useDrafts.getState();
    setDraft(r.drafts.threadDraftKey('plan'), 'Matte, please');
    setDraft(r.drafts.threadDraftKey('fresh'), 'Start with the shed');
    setDraft(r.drafts.threadDraftKey('shed'), 'Never mind');
    invoke.mockImplementation((_channel: string, { id }: { id: string }) =>
      Promise.resolve(
        id === 'plan' ? history : id === 'fresh' ? { ...history, thread: { ...porch, id: 'fresh' } } : null,
      ),
    );
    r.bridge.handleEvent({ type: 'threads-changed', threads: [summary('porch')], waiting: [] });
    const draft = (id: string) => r.drafts.useDrafts.getState().drafts[r.drafts.threadDraftKey(id)];
    await vi.waitFor(() => expect(draft('porch')).toBe('Matte, please'));
    await vi.waitFor(() => expect(draft('shed')).toBeUndefined());
    expect(draft('plan')).toBeUndefined();
    expect(draft('fresh')).toBe('Start with the shed');
    r.drafts.useDrafts.setState({ drafts: {} });
  });

  it('closes a thread that showed once it’s gone, with no error, and loads it no more', async () => {
    invoke.mockReset();
    r.app.useAppState.setState({ error: null });
    r.viewStore.useView.getState().showThread('shed');
    invoke.mockResolvedValue(null);
    r.bridge.handleEvent({ type: 'threads-changed', threads: [], waiting: [] });
    await vi.waitFor(() => expect(r.viewStore.useView.getState().panel).toBe('needs-you'));
    expect(r.viewStore.useView.getState().threadId).toBeNull();
    expect(r.app.useAppState.getState().error).toBeNull();
    invoke.mockClear();
    r.bridge.handleEvent({ type: 'threads-changed', threads: [], waiting: [] });
    expect(invoke).not.toHaveBeenCalledWith('threads.history', expect.anything());
  });

  it('keeps only the latest of two loads of a history, whichever answers last', async () => {
    const answers: ((h: ThreadHistory) => void)[] = [];
    invoke.mockReset();
    invoke.mockImplementation(() => new Promise((res) => answers.push(res)));
    const older = r.threads.useThreads.getState().load('porch');
    const newer = r.threads.useThreads.getState().load('porch');
    answers[1]!({ ...history, entries: history.entries.slice(0, 1) });
    answers[0]!(history);
    await Promise.all([older, newer]);
    expect(r.threads.useThreads.getState().histories['porch']?.entries).toHaveLength(1);
  });

  it('loads where the majordomo’s messages sit, a change that came in meanwhile winning', async () => {
    r.agents.useAgents.setState({ agents: [{ id: 'lead', role: 'lead' } as never] });
    let answer: (links: MessageThreads[]) => void = () => {};
    invoke.mockReset();
    invoke.mockImplementation((channel: string) =>
      channel === 'agents.messages'
        ? Promise.resolve([majordomo('m1', 'Hi', 1), majordomo('m2', 'There', 2)])
        : new Promise((res) => (answer = res)),
    );
    const loading = r.bridge.loadTranscript('lead');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('threads.links', { ids: ['m1', 'm2'] }));
    // Moved out of its last thread while the links loaded: the older answer doesn't bring it back.
    r.bridge.handleEvent({ type: 'thread-links-changed', links: [link('m1')] });
    answer([link('m1', { threadIds: ['porch'] }), link('m2', { threadIds: ['gate'] })]);
    await loading;
    const { threading } = r.chat.useChat.getState();
    expect(threading['m1']).toBeUndefined();
    expect(threading['m2']?.threadIds).toEqual(['gate']);
  });

  it('loads the links of a long chat in parts threads.links takes, the newest first', async () => {
    r.agents.useAgents.setState({ agents: [{ id: 'lead', role: 'lead' } as never] });
    r.chat.useChat.setState({ loaded: {}, threading: {} });
    const many = Array.from({ length: 5_001 }, (_, i) => majordomo(`m${i}`, 'Hi', i));
    invoke.mockReset();
    invoke.mockImplementation((channel: string, input: { ids?: string[] }) =>
      Promise.resolve(
        channel === 'agents.messages'
          ? many
          : (input.ids ?? []).map((id) => link(id, { threadIds: ['porch'] })),
      ),
    );
    await r.bridge.loadTranscript('lead');
    const asked = invoke.mock.calls.filter(([c]) => c === 'threads.links').map(([, i]) => i.ids as string[]);
    expect(asked.map((ids) => ids.length)).toEqual([5_000, 1]);
    expect(asked[0]![0]).toBe('m1');
    expect(asked[1]).toEqual(['m0']);
    expect(r.chat.useChat.getState().threading['m0']?.threadIds).toEqual(['porch']);
  });

  it('tries a failed links load again after a wait, and again on the next change once it gives up', async () => {
    vi.useFakeTimers();
    try {
      r.agents.useAgents.setState({ agents: [{ id: 'lead', role: 'lead' } as never] });
      r.chat.useChat.setState({ loaded: {}, threading: {} });
      let fail = true;
      invoke.mockReset();
      invoke.mockImplementation((channel: string) =>
        channel === 'agents.messages'
          ? Promise.resolve([majordomo('m1', 'Hi', 1)])
          : fail
            ? Promise.reject(new Error('Not now'))
            : Promise.resolve([link('m1', { threadIds: ['gate'] })]),
      );
      const links = () => invoke.mock.calls.filter(([c]) => c === 'threads.links').length;
      await r.bridge.loadTranscript('lead');
      expect(links()).toBe(1);
      // Backing off: 1s, 2s, 4s, then it says so and waits for a change.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(links()).toBe(4);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(links()).toBe(4);
      expect(r.app.useAppState.getState().error).toBe('Not now');
      fail = false;
      r.bridge.handleEvent({ type: 'threads-changed', threads: [], waiting: [] });
      await vi.waitFor(() => expect(r.chat.useChat.getState().threading['m1']?.threadIds).toEqual(['gate']));
      expect(links()).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries the first threads load again after a wait, till a change from main brings them', async () => {
    vi.useFakeTimers();
    const estate = (window as unknown as { estate: Record<string, unknown> }).estate;
    estate['onEvent'] = () => () => {};
    try {
      r.threads.useThreads.setState({ threads: [], waiting: [] });
      r.app.useAppState.setState({ error: null });
      let fail = true;
      invoke.mockReset();
      invoke.mockImplementation((channel: string) =>
        channel === 'threads.list'
          ? fail
            ? Promise.reject(new Error('Not yet'))
            : Promise.resolve([{ thread: porch, asks: [], latest: null, lastAt: 1 }])
          : channel === 'threads.waiting'
            ? Promise.resolve([])
            : // What the rest loads isn't what's checked here.
              new Promise(() => {}),
      );
      const lists = () => invoke.mock.calls.filter(([c]) => c === 'threads.list').length;
      const off = r.bridge.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(lists()).toBe(1);
      expect(r.app.useAppState.getState().error).toBeNull();
      fail = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(lists()).toBe(2);
      expect(r.threads.useThreads.getState().threads.map((t) => t.thread.id)).toEqual(['porch']);
      off();

      // Failing on: it says so after its tries, and a change from main ends them.
      fail = true;
      r.bridge.connect();
      await vi.advanceTimersByTimeAsync(7_000);
      expect(lists()).toBe(6);
      expect(r.app.useAppState.getState().error).toBe('Not yet');
      r.bridge.connect();
      await vi.advanceTimersByTimeAsync(0);
      r.bridge.handleEvent({ type: 'threads-changed', threads: [], waiting: [] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lists()).toBe(7);
    } finally {
      delete estate['onEvent'];
      vi.useRealTimers();
    }
  });

  it('tries the first load of the agents again after a wait, and drops a disconnected one', async () => {
    vi.useFakeTimers();
    const estate = (window as unknown as { estate: Record<string, unknown> }).estate;
    estate['onEvent'] = () => () => {};
    const agents = r.agents.useAgents;
    try {
      agents.setState({ agents: [], loaded: false });
      r.app.useAppState.setState({ error: null });
      let fail = true;
      const loaded: Record<string, unknown> = { 'agents.list': [{ id: 'pip', role: 'worker' }] };
      invoke.mockReset();
      invoke.mockImplementation((channel: string) =>
        channel === 'agents.list' && fail
          ? Promise.reject(new Error('Not yet'))
          : channel.startsWith('threads.') || channel === 'rooms.messages' || channel === 'settings.list'
            ? // What the rest loads isn't what's checked here.
              new Promise(() => {})
            : Promise.resolve(loaded[channel] ?? []),
      );
      const lists = () => invoke.mock.calls.filter(([c]) => c === 'agents.list').length;
      const off = r.bridge.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(lists()).toBe(1);
      expect(agents.getState().loaded).toBe(false);
      fail = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(lists()).toBe(2);
      expect(agents.getState()).toMatchObject({ loaded: true, agents: [{ id: 'pip' }] });
      off();

      // Disconnected: its retry is dropped, and so is a load still under way.
      agents.setState({ agents: [], loaded: false });
      fail = true;
      const again = r.bridge.connect();
      await vi.advanceTimersByTimeAsync(0);
      again();
      fail = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lists()).toBe(3);
      let arrive!: (v: unknown) => void;
      invoke.mockImplementation((channel: string) =>
        channel === 'agents.list'
          ? new Promise((resolve) => (arrive = resolve))
          : channel.startsWith('threads.') || channel === 'rooms.messages' || channel === 'settings.list'
            ? new Promise(() => {})
            : Promise.resolve([]),
      );
      const late = r.bridge.connect();
      await vi.advanceTimersByTimeAsync(0);
      late();
      arrive([{ id: 'moss', role: 'worker' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(agents.getState().loaded).toBe(false);
    } finally {
      delete estate['onEvent'];
      vi.useRealTimers();
    }
  });

  it('keeps trying the first load of the agents after it says it failed, till it loads', async () => {
    vi.useFakeTimers();
    const estate = (window as unknown as { estate: Record<string, unknown> }).estate;
    estate['onEvent'] = () => () => {};
    const agents = r.agents.useAgents;
    const appState = r.app.useAppState;
    try {
      agents.setState({ agents: [], loaded: false });
      appState.setState({ error: null });
      let fail = true;
      invoke.mockReset();
      invoke.mockImplementation((channel: string) =>
        channel === 'agents.list' && fail
          ? Promise.reject(new Error('Not yet'))
          : channel.startsWith('threads.') || channel === 'rooms.messages' || channel === 'settings.list'
            ? new Promise(() => {})
            : Promise.resolve(channel === 'agents.list' ? [{ id: 'pip', role: 'worker' }] : []),
      );
      const lists = () => invoke.mock.calls.filter(([c]) => c === 'agents.list').length;
      const off = r.bridge.connect();
      // Its tries: at once, then after 1, 2 and 4 seconds. It says so after the last.
      await vi.advanceTimersByTimeAsync(7_000);
      expect(lists()).toBe(4);
      expect(appState.getState().error).toBe('Not yet');
      appState.setState({ error: null });
      // Then on, every 8 seconds, without saying so again.
      await vi.advanceTimersByTimeAsync(16_000);
      expect(lists()).toBe(6);
      expect(appState.getState().error).toBeNull();
      fail = false;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(agents.getState()).toMatchObject({ loaded: true, agents: [{ id: 'pip' }] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lists()).toBe(7);
      off();
    } finally {
      delete estate['onEvent'];
      vi.useRealTimers();
    }
  });

  it('applies thread-links-changed and show-thread', () => {
    r.bridge.handleEvent({ type: 'thread-links-changed', links: [link('m9', { threadIds: ['gate'] })] });
    expect(r.chat.useChat.getState().threading['m9']?.threadIds).toEqual(['gate']);
    r.viewStore.useView.getState().show(null);
    r.bridge.handleEvent({ type: 'show-thread', threadId: 'gate' });
    expect(r.viewStore.useView.getState()).toMatchObject({ panel: 'thread', threadId: 'gate' });
  });
});

describe('a thread’s tab and details in the chat', () => {
  it('names the thread and how many asks are open, and folds the reports', () => {
    seedThreads([
      { thread: porch, asks: [ask('a1'), ask('a2', { waitsOn: 'majordomo' })], latest: null, lastAt: 1 },
    ]);
    const tab = renderToStaticMarkup(createElement(r.parts.ThreadTab, { threadId: 'porch', waits: true }));
    expect(tab).toContain('Paint the porch');
    expect(tab).toContain('2 open');
    expect(tab).toContain('Waiting on you');
    const details = renderToStaticMarkup(
      createElement(r.parts.Details, {
        reports: [report('r1', 'Pip', 'Done', 1), report('r2', 'Moss', 'Also', 2)],
      }),
    );
    expect(details).toContain('· Pip &amp; Moss');
  });
});

describe('a thread’s reply draft', () => {
  const summary = (id: string): ThreadSummary => ({
    thread: { ...porch, id, title: id },
    asks: [],
    latest: null,
    lastAt: 1,
  });
  const draftOf = (threadId: string) =>
    r.drafts.useDrafts.getState().drafts[r.drafts.threadDraftKey(threadId)];

  beforeEach(() => {
    invoke.mockReset();
    r.viewStore.useView.getState().show(null);
    r.drafts.useDrafts.setState({ drafts: {} });
  });

  it('goes once it’s sent, and comes back if it couldn’t go', async () => {
    const { setDraft } = r.drafts.useDrafts.getState();
    invoke.mockResolvedValue(undefined);
    setDraft(r.drafts.threadDraftKey('porch'), ' Green, please ');
    await r.threads.useThreads.getState().reply('porch');
    expect(invoke).toHaveBeenCalledWith('threads.reply', { id: 'porch', text: 'Green, please' });
    expect(draftOf('porch')).toBeUndefined();
    expect(JSON.parse(stored.get('estate.drafts') ?? '{}')).toEqual({});

    invoke.mockRejectedValue(new Error('Not sent'));
    setDraft(r.drafts.threadDraftKey('porch'), 'Grey, then');
    await r.threads.useThreads.getState().reply('porch');
    expect(draftOf('porch')).toBe('Grey, then');
  });

  it('taken back from the queue, goes back to the one box it came from, with nothing failing', async () => {
    const { setDraft } = r.drafts.useDrafts.getState();
    r.app.useAppState.setState({ error: null });
    setDraft(r.drafts.threadDraftKey('porch'), 'Then the gate');
    invoke.mockResolvedValue('Two coats');
    const q = { id: 'q1', text: 'Two coats', from: null, queuedAt: 1, inThread: 'porch' };
    await expect(r.threads.takeBack('lead', q)).resolves.toBe(false);
    expect(invoke).toHaveBeenCalledWith('agents.unqueue', { id: 'lead', queuedId: 'q1' });
    expect(draftOf('porch')).toBe('Two coats\nThen the gate');
    expect(r.drafts.useDrafts.getState().drafts['lead']).toBeUndefined();
    expect(r.viewStore.useView.getState()).toMatchObject({ panel: 'thread', threadId: 'porch' });

    // An answer, to its ask's form while it's open; else, like the person's own, to the majordomo's box.
    invoke.mockResolvedValue('Matte');
    const answer = { id: 'q2', text: 'Matte', from: null, queuedAt: 1, answering: 'a-open' };
    const open = { id: 'a-open', kind: 'question', question: 'Which finish?' } as Ask;
    await expect(r.threads.takeBack('lead', answer, open)).resolves.toBe(false);
    expect(r.drafts.useDrafts.getState().drafts[r.drafts.cardDraftKey('a-open')]).toBe('Matte');
    expect(r.viewStore.useView.getState().panel).toBe('needs-you');
    await expect(r.threads.takeBack('lead', answer)).resolves.toBe(true);
    expect(r.drafts.useDrafts.getState().drafts['lead']).toBe('Matte');
    // A form's answers, a line a question: each back to its own question's box.
    invoke.mockResolvedValue('Pine\nTall');
    const form = {
      id: 'form',
      kind: 'permission',
      questions: [
        { question: 'Which wood?', options: [] },
        { question: 'How tall?', options: [] },
      ],
    } as unknown as Ask;
    await r.threads.takeBack('lead', { ...answer, text: 'Pine\nTall', answering: 'form' }, form);
    const { drafts } = r.drafts.useDrafts.getState();
    expect([drafts[r.drafts.cardDraftKey('form')], drafts[r.drafts.cardDraftKey('form', 1)]]).toEqual([
      'Pine',
      'Tall',
    ]);
    expect(draftOf('porch')).toBe('Two coats\nThen the gate');
    expect(r.app.useAppState.getState().error).toBeNull();
  });

  it('goes with its thread once main says it’s gone, but not the one showing, nor other drafts', async () => {
    invoke.mockReset();
    invoke.mockResolvedValue(null);
    const { setDraft } = r.drafts.useDrafts.getState();
    for (const id of ['porch', 'gate', 'shed']) setDraft(r.drafts.threadDraftKey(id), `About the ${id}`);
    setDraft('lead', 'To the majordomo');
    setDraft('Madea', 'To an agent');
    // Nothing in the shed yet, so it isn't listed, but its box is open.
    r.viewStore.useView.getState().showThread('shed');
    r.threads.useThreads.getState().set([summary('porch')], []);
    await vi.waitFor(() =>
      expect(Object.keys(r.drafts.useDrafts.getState().drafts).sort()).toEqual(
        ['lead', 'Madea', r.drafts.threadDraftKey('porch'), r.drafts.threadDraftKey('shed')].sort(),
      ),
    );
    r.viewStore.useView.getState().show(null);
    r.threads.useThreads.getState().set([], []);
    await vi.waitFor(() => expect(draftOf('porch')).toBeUndefined());
    expect(draftOf('shed')).toBeUndefined();
    expect(r.drafts.useDrafts.getState().drafts['lead']).toBe('To the majordomo');
  });
});
