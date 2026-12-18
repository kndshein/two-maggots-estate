// Needs-you as a view of the threads (ME-224), the pills and the rooms' yellow cards
// that agree with it. Rendered on a server, as here, a store's hooks give its
// first state, so each test seeds that.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SENDER, type Agent, type Room } from '../../src/shared/models';
import type { Ask, NeedsYouRow, ThreadSummary } from '../../src/shared/threads';

type Renderer = {
  view: typeof import('../../src/renderer/needs-you/NeedsYouView');
  pill: typeof import('../../src/renderer/rooms/AgentPill');
  room: typeof import('../../src/renderer/rooms/RoomPage');
  card: typeof import('../../src/renderer/rooms/RoomCard');
  work: typeof import('../../src/renderer/rooms/RoomWork');
  sidebar: typeof import('../../src/renderer/rooms/Sidebar');
  store: typeof import('../../src/renderer/store/needs-you');
  threads: typeof import('../../src/renderer/store/threads');
  agents: typeof import('../../src/renderer/store/agents');
  rooms: typeof import('../../src/renderer/store/rooms');
  view_: typeof import('../../src/renderer/store/view');
  drafts: typeof import('../../src/renderer/store/drafts');
};

const agent = (id: string, name: string, over: Partial<Agent> = {}): Agent =>
  ({
    id,
    name,
    role: 'worker',
    engine: 'claude',
    roomId: 'hall',
    status: 'idle',
    worktrees: [],
    repoWorktrees: [],
    ...over,
  }) as unknown as Agent;

const ROOMS = [
  { id: 'hall', name: 'Mossy Hall', kind: 'repo', path: 'C:/made-up/hall' },
  { id: 'loft', name: 'Fern Loft', kind: 'repo', path: 'C:/made-up/loft' },
] as unknown as Room[];

const AGENTS = [
  agent('lead', 'Majordomo', { role: 'lead', roomId: null }),
  agent('pip', 'Pip'),
  agent('wren', 'Wren'),
];

const base = { threadId: 't1', createdAt: 1, resolvedAt: null } as const;
const question = (id: string, agentId: string, waitsOn: Ask['waitsOn'], over: object = {}): Ask => ({
  ...base,
  kind: 'question',
  question: `Blue or green, ${id}?`,
  options: ['Blue', 'Green'],
  id,
  agentId,
  waitsOn,
  ...over,
});
const toolPrompt: Ask = {
  ...base,
  kind: 'permission',
  id: 'perm',
  agentId: 'pip',
  waitsOn: 'papa',
  requestId: 'req-1',
  tool: 'Bash',
  input: { command: 'npm run sweep' },
};
const latePrompt: Ask = {
  ...base,
  kind: 'permission',
  id: 'late',
  agentId: 'pip',
  waitsOn: 'papa',
  late: true,
  requestId: 'req-2',
  tool: 'AskUserQuestion',
  input: {},
  questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }] }],
};

const summary = (
  id: string,
  roomId: string | null,
  asks: Ask[],
  title = `Paint the ${id} gate`,
): ThreadSummary => ({
  thread: { id, issue: null, title, roomId, createdAt: 0 },
  asks: asks.map((a) => ({ ...a, threadId: id })),
  latest: null,
  lastAt: 5,
});

function seed(threads: ThreadSummary[], waiting?: NeedsYouRow[]) {
  Object.assign(r.threads.useThreads.getInitialState(), {
    threads,
    waiting:
      waiting ??
      threads
        .filter((s) => s.asks.some((a) => a.waitsOn === 'papa'))
        .map((s) => ({ kind: 'thread', summary: s })),
  });
}

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
/** A server render reads a store's initial state, not what's been set since: these renders read the drafts as they are now. */
function withDrafts(el: Parameters<typeof renderToStaticMarkup>[0]) {
  const { drafts } = r.drafts.useDrafts.getState();
  Object.assign(r.drafts.useDrafts.getInitialState(), { drafts });
  return html(el);
}

// Loaded as the file is, not in a hook: under a full run's load, loading the renderer's views can
// outlast a hook's timeout, and collecting a file has none.
// The renderer reads the preload API, and local storage for drafts, as it loads.
const store = new Map<string, string>();
vi.stubGlobal('window', { estate: {} });
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
});
const r: Renderer = {
  view: await import('../../src/renderer/needs-you/NeedsYouView'),
  pill: await import('../../src/renderer/rooms/AgentPill'),
  room: await import('../../src/renderer/rooms/RoomPage'),
  card: await import('../../src/renderer/rooms/RoomCard'),
  work: await import('../../src/renderer/rooms/RoomWork'),
  sidebar: await import('../../src/renderer/rooms/Sidebar'),
  store: await import('../../src/renderer/store/needs-you'),
  threads: await import('../../src/renderer/store/threads'),
  agents: await import('../../src/renderer/store/agents'),
  rooms: await import('../../src/renderer/store/rooms'),
  view_: await import('../../src/renderer/store/view'),
  drafts: await import('../../src/renderer/store/drafts'),
};
Object.assign(r.agents.useAgents.getInitialState(), { agents: AGENTS, loaded: true });
Object.assign(r.rooms.useRooms.getInitialState(), { rooms: ROOMS });
afterAll(() => vi.unstubAllGlobals());

beforeEach(() => seed([]));

describe('a Needs-you thread row', () => {
  it('shows the thread, its room, and each ask waiting on the person, but not those on the majordomo', () => {
    const s = summary('gate', 'hall', [
      question('q1', 'lead', 'papa'),
      toolPrompt,
      latePrompt,
      question('q2', 'wren', 'majordomo', { question: 'Should I sand it first?' }),
    ]);
    const row = html(createElement(r.view.ThreadRow, { summary: s }));
    expect(row).toContain('Paint the gate gate');
    expect(row).toContain('<span class="ny-room">Mossy Hall</span>');
    // The majordomo's question, with its options.
    expect(row).toContain('Blue or green, q1?');
    expect(row).toContain('>Blue</span>');
    // The live prompt, as the chat shows it, with who asked.
    expect(row).toContain('Permission request for Bash');
    expect(row).toContain('Pip');
    // The late one: its answer goes as a message.
    expect(row).toContain('Which database?');
    expect(row).toContain('goes to it as a message');
    // Only one row, and nothing of what waits on the majordomo.
    expect(row.match(/class="ny-item/g)).toHaveLength(1);
    expect(row).not.toContain('Should I sand it first?');
    expect(row).toContain('Open thread');
  });

  it('writes its time as the chats do (“4:07pm”), not the locale’s padded “04:07 PM”', async () => {
    const { resetClock } = await import('../../src/renderer/usage-format');
    const today = new Date();
    today.setHours(16, 7, 0, 0);
    const at = today.getTime();
    const s = summary('gate', 'hall', [question('q1', 'lead', 'papa', { createdAt: at })]);
    const row = html(createElement(r.view.ThreadRow, { summary: s }));
    expect(row).toContain(`<span class="ny-time">${resetClock(at)}</span>`);
    expect(row).not.toMatch(/04:07/);
    const yesterday = at - 24 * 60 * 60 * 1000;
    const old = summary('gate', 'hall', [question('q1', 'lead', 'papa', { createdAt: yesterday })]);
    expect(html(createElement(r.view.ThreadRow, { summary: old }))).toContain(
      `<span class="ny-time">Yesterday ${resetClock(yesterday)}</span>`,
    );
  });

  it('answers a question with no options in words, in a box kept per ask', () => {
    const before = r.drafts.useDrafts.getInitialState().drafts;
    r.drafts.useDrafts.getState().setDraft(r.drafts.cardDraftKey('words'), 'Sage, please');
    Object.assign(r.drafts.useDrafts.getInitialState(), { drafts: r.drafts.useDrafts.getState().drafts });
    try {
      const s = summary('gate', 'hall', [question('words', 'lead', 'papa', { options: undefined })]);
      const row = html(createElement(r.view.ThreadRow, { summary: s }));
      expect(row).toContain('aria-label="Your answer: Blue or green, words?"');
      expect(row).toContain('Sage, please');
    } finally {
      Object.assign(r.drafts.useDrafts.getInitialState(), { drafts: before });
    }
  });

  it('answers a late tool prompt in words, to the agent that asked, or dismisses it', () => {
    const late: Ask = { ...toolPrompt, id: 'late-bash', late: true };
    const row = html(createElement(r.view.ThreadRow, { summary: summary('gate', 'hall', [late]) }));
    expect(row).toContain('It asked:');
    expect(row).toContain('placeholder="Your answer to Pip…');
    expect(row).toContain('goes to it as a message');
    expect(row).toContain('>Dismiss</button>');
    expect(row).not.toContain('Permission request for Bash');
  });

  it('offers only to dismiss an ask whose agent is archived: nobody would take the answer', () => {
    const gone: Ask = { ...toolPrompt, id: 'gone', agentId: 'moss', late: true };
    const row = html(createElement(r.view.ThreadRow, { summary: summary('gate', 'hall', [gone]) }));
    expect(row).toContain('The agent that asked this is archived');
    expect(row).toContain('>Dismiss</button>');
    expect(row).not.toContain('placeholder=');
  });

  it('says nothing of an ask’s agent till the agents have loaded: the threads can come first', () => {
    const early: Ask = { ...toolPrompt, id: 'early', late: true };
    const was = r.agents.useAgents.getInitialState();
    Object.assign(was, { agents: [], loaded: false });
    try {
      const row = html(createElement(r.view.ThreadRow, { summary: summary('gate', 'hall', [early]) }));
      expect(row).not.toContain('archived');
      expect(row).not.toContain('>Dismiss</button>');
    } finally {
      Object.assign(was, { agents: AGENTS, loaded: true });
    }
  });

  it('answers the app’s own asks (a plan to choose), which no agent asked', () => {
    const plan = question('plan', APP_SENDER, 'papa', { question: 'Choose a plan for QQ-5' });
    const row = html(createElement(r.view.ThreadRow, { summary: summary('gate', 'hall', [plan]) }));
    expect(row).toContain('Choose a plan for QQ-5');
    expect(row).toContain('>Blue</span>');
    expect(row).not.toContain('archived');
  });

  it('only says a late prompt goes as a message when it’s late', () => {
    const s = summary('gate', null, [{ ...latePrompt, late: undefined }]);
    expect(html(createElement(r.view.ThreadRow, { summary: s }))).not.toContain('goes to it as a message');
  });

  it('says which room a crew offer is about (ME-156), with Keep and Archive', () => {
    const crew: Ask = {
      ...base,
      kind: 'crew',
      id: 'crew',
      agentId: 'lead',
      waitsOn: 'papa',
      agentIds: ['pip', 'wren'],
    };
    const row = html(createElement(r.view.ThreadRow, { summary: summary('spare', 'loft', [crew]) }));
    expect(row).toContain('Fern Loft has more agents than its crew needs. Archive Pip, Wren?');
    expect(row).toContain('>Keep them</button>');
    expect(row).toContain('>Archive them</button>');
  });
});

describe('the majordomo’s error row', () => {
  it('shows the error as written, with a way to dismiss it', () => {
    const error = { agentId: 'lead', messageId: 'm9', message: 'API Error: <overloaded>', at: 2 };
    const out = html(createElement(r.view.ErrorRow, { error }));
    expect(out).toContain('ny-item ny-error');
    expect(out).toContain('API Error: &lt;overloaded&gt;');
    expect(out).toContain('>Dismiss</button>');
  });

  it('lists in Needs-you beside the thread rows, one row per thread', () => {
    const s = summary('gate', 'hall', [question('q1', 'lead', 'papa'), question('q3', 'pip', 'papa')]);
    seed(
      [s],
      [
        { kind: 'thread', summary: s },
        { kind: 'error', error: { agentId: 'lead', messageId: 'm9', message: 'Boom', at: 2 } },
      ],
    );
    const out = html(createElement(r.view.NeedsYouView));
    expect(out.match(/class="ny-item/g)).toHaveLength(2);
    expect(out).toContain('Boom');
  });
});

describe('pills', () => {
  const pill = (a: Agent) => html(createElement(r.pill.AgentPill, { agent: a }));
  const pip = AGENTS[1]!;

  it('turn yellow only for what waits on the person, and outlined for what waits on the majordomo', () => {
    expect(r.pill.pillState(pip, 'papa')).toBe('waiting');
    expect(r.pill.pillState(pip, 'majordomo')).toBe('asking');
    expect(r.pill.pillState(pip, null)).toBe('idle');
    // A prompt the majordomo sees to isn't the person's, whatever the agent's status says.
    expect(r.pill.pillState({ ...pip, status: 'waiting_permission' }, null)).not.toBe('waiting');

    seed([summary('gate', 'hall', [question('q', 'pip', 'majordomo')])]);
    expect(pill(pip)).toContain('pill pill-asking');
    expect(pill(pip)).toContain('Waiting on the majordomo');
    seed([summary('gate', 'hall', [question('q', 'pip', 'majordomo'), question('q2', 'pip', 'papa')])]);
    expect(pill(pip)).toContain('pill pill-waiting');
    seed([]);
    expect(pill(pip)).toContain('pill pill-idle');
  });

  it('leave a room’s questions off the majordomo’s pill: they’re the room’s', () => {
    const inRoom = summary('gate', 'hall', [question('q', 'lead', 'papa')]);
    const noRoom = summary('lunch', null, [question('q2', 'lead', 'papa')]);
    expect(r.store.majordomoWaitsOn('lead', [inRoom])).toBeNull();
    expect(r.store.majordomoWaitsOn('lead', [inRoom, noRoom])).toBe('papa');
    // Its own live prompt has nobody else to answer it.
    const prompt = summary('gate', 'hall', [{ ...toolPrompt, agentId: 'lead' }]);
    expect(r.store.majordomoWaitsOn('lead', [prompt])).toBe('papa');
  });

  it('show the majordomo waiting on nobody, not itself, while the person’s answer to its own ask is on its way to it', () => {
    const inHand = (s: ThreadSummary): ThreadSummary => ({
      ...s,
      asks: s.asks.map((a) => ({ ...a, waitsOn: 'majordomo' as const, inHand: true as const })),
    });
    const noRoom = inHand(summary('lunch', null, [question('q', 'lead', 'papa')]));
    const prompt = inHand(summary('gate', 'hall', [{ ...toolPrompt, agentId: 'lead' }]));
    expect(r.store.majordomoWaitsOn('lead', [noRoom])).toBeNull();
    expect(r.store.majordomoWaitsOn('lead', [prompt])).toBeNull();
    // Another of its asks still waiting on the person still shows.
    expect(
      r.store.majordomoWaitsOn('lead', [noRoom, summary('tea', null, [question('q2', 'lead', 'papa')])]),
    ).toBe('papa');
  });
});

describe('a room’s page', () => {
  it('files its threads waiting on the person under it, without its own name, and lists its other threads', () => {
    seed([
      summary('gate', 'hall', [question('q1', 'lead', 'papa')]),
      summary('fence', 'hall', [], 'Mend the fence'),
      summary('roof', 'loft', [question('q2', 'lead', 'papa')], 'Patch the roof'),
    ]);
    const page = html(createElement(r.room.RoomPage, { roomId: 'hall' }));
    expect(page).toContain('<h2>Mossy Hall</h2>');
    expect(page).not.toContain('class="ny-room"');
    expect(page).toContain('Blue or green, q1?');
    expect(page).toContain('Mend the fence');
    // Another room's isn't here.
    expect(page).not.toContain('Patch the roof');
  });

  it('writes its threads’ times as the chats do', async () => {
    const { whenShort } = await import('../../src/renderer/chat/transcript');
    const fence = { ...summary('fence', 'hall', [], 'Mend the fence'), lastAt: Date.now() };
    seed([fence]);
    const page = html(createElement(r.room.RoomPage, { roomId: 'hall' }));
    expect(page).toContain(whenShort(fence.lastAt));
    expect(page).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{2,4}/);
  });

  it('names a plan with no issue by its thread’s short title (ME-201), or its task’s first line with none', () => {
    const task =
      'Plan how to rebuild the potting bench.\n\nIt wobbles, the top has split, and the legs are rotten.';
    const flying = (draft: string, threadId?: string) => ({
      issue: null,
      draft,
      task,
      worked: false,
      roomId: 'hall',
      delegationId: `d-${draft}`,
      workerAgentId: 'pip',
      since: 1,
      ...(threadId ? { threadId } : {}),
    });
    const queued = {
      id: 'q-1',
      roomId: 'hall',
      position: 1,
      args: {
        task: 'Plan the cold frame.\n\nGlass from the old shed windows.',
        engine: 'claude',
        phase: 'plan',
      },
      queuedAt: 1,
      threadId: 'frame',
    };
    seed([summary('bench', 'hall', [], 'Potting bench'), summary('frame', 'hall', [], 'Cold frame')]);
    const before = r.rooms.useRooms.getInitialState().load;
    Object.assign(r.rooms.useRooms.getInitialState(), {
      load: {
        hall: {
          roomId: 'hall',
          limit: null,
          full: false,
          inFlight: [flying('a', 'bench'), flying('b', 'long-gone')],
          queue: [queued],
          blocked: [],
          paused: {},
        },
      },
    });
    try {
      const page = html(createElement(r.room.RoomPage, { roomId: 'hall' }));
      expect(page).toContain('Plan with no issue: <button class="link">Potting bench</button>');
      expect(page).toContain('Plan with no issue: <button class="link">Cold frame</button>');
      // No thread to go by (or one no longer listed): the task's first line, whole in its tooltip.
      expect(page).toContain('“Plan how to rebuild the potting bench.”');
      expect(page).not.toContain('Glass from the old shed windows');
      expect(page.match(/the legs are rotten/g)).toHaveLength(1);
      // The room card's tooltip names them the same way.
      const tip = r.work.loadTitle(
        r.rooms.useRooms.getInitialState().load.hall!,
        r.threads.useThreads.getInitialState().threads,
      );
      expect(tip).toContain('Plan with no issue: “Potting bench”');
      expect(tip).toContain('Plan with no issue: “Plan how to rebuild the potting bench.”');
      expect(tip).not.toContain('It wobbles');
      expect(tip).toContain('Queued: a plan with no issue (“Cold frame”)');
    } finally {
      Object.assign(r.rooms.useRooms.getInitialState(), { load: before });
    }
  });
});

describe('the rooms’ yellow cards', () => {
  it('comes from the threads waiting on the person, in the card and the collapsed tiles', () => {
    seed([
      summary('gate', 'hall', [question('q1', 'lead', 'papa')]),
      summary('roof', 'loft', [question('q2', 'pip', 'majordomo')]),
    ]);
    const card = (room: Room) => html(createElement(r.card.RoomCard, { room }));
    expect(card(ROOMS[0]!)).toMatch(/class="room-card waits/);
    expect(card(ROOMS[1]!)).not.toMatch(/class="room-card waits/);

    Object.assign(r.view_.useView.getInitialState(), { collapsed: true });
    const strip = html(createElement(r.sidebar.Sidebar));
    Object.assign(r.view_.useView.getInitialState(), { collapsed: false });
    expect(strip).toContain('title="Mossy Hall: waiting on you"');
    expect(strip).not.toContain('title="Fern Loft: waiting on you"');
    expect(strip).toContain('aria-label="Needs you: 1"');
  });

  it('carry a strip on top going to the oldest ask waiting on the person, in its thread or the majordomo’s chat', () => {
    seed([
      summary('gate', 'hall', [question('q1', 'lead', 'papa', { messageId: 'm1', createdAt: 3 })]),
      summary('roof', 'loft', [question('q2', 'pip', 'majordomo')]),
    ]);
    const card = (room: Room) => html(createElement(r.card.RoomCard, { room }));
    const hall = card(ROOMS[0]!);
    // First in the card, so it sits on top.
    expect(hall).toMatch(/^<li class="room-card waits[^"]*"><div class="room-card-waiting">/);
    expect(hall).toContain('aria-label="Go to it in its thread"');
    expect(hall).toContain('aria-label="Go to it in the majordomo’s chat"');
    expect(card(ROOMS[1]!)).not.toContain('room-card-waiting');
  });

  it('leave the crown off when no message of the majordomo’s asked it: the arrow still opens its thread', () => {
    seed([summary('gate', 'hall', [toolPrompt])]);
    const hall = html(createElement(r.card.RoomCard, { room: ROOMS[0]! }));
    expect(hall).toContain('aria-label="Go to it in its thread"');
    expect(hall).not.toContain('majordomo’s chat');
  });
});

describe('the yellow card’s strip', () => {
  type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
  /** The elements the strip returns, depth first (it uses no hooks, so it's called as a function). */
  const all = (node: unknown): El[] => {
    if (Array.isArray(node)) return node.flatMap(all);
    if (!node || typeof node !== 'object' || !('props' in node)) return [];
    const el = node as El;
    return [el, ...all(el.props.children)];
  };
  const strip = (target: { threadId: string; askId: string; messageId?: string }) =>
    all(r.card.WaitingStrip({ target }));
  const button = (els: El[], label: string) =>
    els.find((e) => e.props.label === label || e.props['aria-label'] === label);

  it('opens the message in its thread with the arrow, and in the majordomo’s chat with the crown', () => {
    const view = r.view_.useView;
    const before = view.getState();
    try {
      const els = strip({ threadId: 'gate', askId: 'q1', messageId: 'm1' });
      (button(els, 'Go to it in its thread')!.props.onClick as () => void)();
      expect(view.getState()).toMatchObject({ panel: 'thread', threadId: 'gate', focusMessage: 'm1' });

      view.setState({ panel: 'room', roomId: 'hall', focusMessage: null });
      (button(els, 'Go to it in the majordomo’s chat')!.props.onClick as () => void)();
      expect(r.agents.useAgents.getState().selectedId).toBe('lead');
      expect(view.getState()).toMatchObject({ panel: null, focusMessage: 'm1' });
    } finally {
      view.setState(before, true);
      r.agents.useAgents.setState({ selectedId: null });
    }
  });

  it('opens the thread with nothing to scroll to when no message asked it', () => {
    const view = r.view_.useView;
    const before = view.getState();
    try {
      const els = strip({ threadId: 'gate', askId: 'perm' });
      expect(button(els, 'Go to it in the majordomo’s chat')).toBeUndefined();
      (button(els, 'Go to it in its thread')!.props.onClick as () => void)();
      expect(view.getState()).toMatchObject({ panel: 'thread', threadId: 'gate', focusMessage: null });
    } finally {
      view.setState(before, true);
    }
  });

  it('keeps its clicks off the card, which would open the room’s page', () => {
    const go = strip({ threadId: 'gate', askId: 'q1', messageId: 'm1' }).find(
      (e) => e.props.className === 'room-card-waiting-go',
    )!;
    const e = { stopPropagation: vi.fn() };
    (go.props.onClick as (e: unknown) => void)(e);
    expect(e.stopPropagation).toHaveBeenCalledOnce();
  });
});

describe('half-typed answers', () => {
  it('are kept while their ask is open in a thread, and dropped once it closes', () => {
    const { setDraft } = r.drafts.useDrafts.getState();
    setDraft(r.drafts.cardDraftKey('open'), 'Still typing');
    setDraft(r.drafts.cardDraftKey('closed'), 'Too late');
    setDraft('pip', 'In its chat');
    r.threads.useThreads.getState().set([summary('gate', 'hall', [question('open', 'lead', 'papa')])], []);
    const drafts = r.drafts.useDrafts.getState().drafts;
    expect(drafts[r.drafts.cardDraftKey('open')]).toBe('Still typing');
    expect(drafts[r.drafts.cardDraftKey('closed')]).toBeUndefined();
    expect(drafts.pip).toBe('In its chat');
  });

  it('fill each question’s own-answer box from its ask’s drafts, and drop them once the ask closes', () => {
    // Saving what's typed is an effect, which a server render doesn't run: this covers restoring and dropping.
    const { setDraft } = r.drafts.useDrafts.getState();
    // The first box is the ask's own key: a reply taken back from the queue lands in it.
    setDraft(r.drafts.cardDraftKey('pick'), 'Teal, if there’s any left');
    setDraft(r.drafts.cardDraftKey('form', 1), 'Postgres');
    setDraft(r.drafts.cardDraftKey('gone', 1), 'Too late');
    const form: Ask = {
      ...latePrompt,
      id: 'form',
      questions: [
        { question: 'Which database?', options: [{ label: 'SQLite' }] },
        { question: 'Which host?', options: [{ label: 'At home' }] },
      ],
    };
    const threads = [summary('gate', 'hall', [question('pick', 'lead', 'papa'), form])];
    r.threads.useThreads.getState().set(threads, []);
    expect(r.drafts.useDrafts.getState().drafts[r.drafts.cardDraftKey('gone', 1)]).toBeUndefined();
    const row = withDrafts(createElement(r.view.ThreadRow, { summary: threads[0]! }));
    expect(row).toContain('value="Teal, if there’s any left"');
    // Each question of a form its own, in order.
    expect(row).toMatch(/Which database\?[\s\S]*value=""[\s\S]*Which host\?[\s\S]*value="Postgres"/);
    r.threads.useThreads.getState().set([], []);
    const left = Object.keys(r.drafts.useDrafts.getState().drafts).filter((k) => k.startsWith('decision:'));
    expect(left).toEqual([]);
  });
  it('get back an answer that never went, in its ask’s boxes (a form’s a line each), once, with every form saying so', () => {
    const lost = (createdAt: number) => ({
      text: 'Teal, please',
      reason: 'the app quit before it went',
      createdAt,
    });
    const words = question('words', 'lead', 'papa', { options: undefined, unsent: lost(7) });
    const picks = question('picks', 'lead', 'papa', { unsent: lost(8) });
    const form: Ask = { ...latePrompt, id: 'form', unsent: lost(9) };
    // Something typed since stays: the notice says what the answer was instead.
    r.drafts.useDrafts.getState().setDraft(r.drafts.cardDraftKey('form'), 'Postgres');
    const threads = [summary('gate', 'hall', [words, picks, form])];
    r.threads.useThreads.getState().set(threads, []);
    const drafts = r.drafts.useDrafts.getState().drafts;
    expect(drafts[r.drafts.cardDraftKey('words')]).toBe('Teal, please');
    expect(drafts[r.drafts.cardDraftKey('picks')]).toBe('Teal, please');
    expect(drafts[r.drafts.cardDraftKey('form')]).toBe('Postgres');
    const row = withDrafts(createElement(r.view.ThreadRow, { summary: threads[0]! }));
    expect(row).toMatch(/Blue or green, words\?[\s\S]*Teal, please<\/textarea>/);
    expect(row).toMatch(/Blue or green, picks\?[\s\S]*value="Teal, please"/);
    expect(
      row.match(
        /Your last answer wasn(&#x27;|')t sent \(the app quit before it went\)\. It(&#x27;|')s back in the box/g,
      ),
    ).toHaveLength(2);
    expect(row).toContain('It was: “Teal, please”');
    // A form's answers, a line a question, each back in its own box.
    const two: Ask = {
      ...latePrompt,
      id: 'two',
      questions: [...latePrompt.questions!, { question: 'Which host?', options: [{ label: 'At home' }] }],
      unsent: { ...lost(10), text: 'Postgres\nIn the shed' },
    };
    r.threads.useThreads.getState().set([summary('gate', 'hall', [two])], []);
    const twoRow = withDrafts(createElement(r.view.ThreadRow, { summary: summary('gate', 'hall', [two]) }));
    expect(twoRow).toMatch(
      /Which database\?[\s\S]*value="Postgres"[\s\S]*Which host\?[\s\S]*value="In the shed"/,
    );
    expect(twoRow).toMatch(/It(&#x27;|')s back in the box/);
    r.threads.useThreads.getState().set(threads, []);
    // Cleared by the person, it stays clear as the threads change.
    r.drafts.useDrafts.getState().setDraft(r.drafts.cardDraftKey('words'), '');
    r.threads.useThreads.getState().set([...threads], []);
    expect(r.drafts.useDrafts.getState().drafts[r.drafts.cardDraftKey('words')] ?? '').toBe('');
  });

  it('puts a lost answer back once, not again after a restart once cleared, and again for another one lost', async () => {
    const lost = (createdAt: number) => ({
      text: 'Teal, please',
      reason: 'the app quit before it went',
      createdAt,
    });
    const box = () => r.drafts.useDrafts.getState().drafts[r.drafts.cardDraftKey('porch')] ?? '';
    const asked = (createdAt: number) => [
      summary('gate', 'hall', [
        question('porch', 'lead', 'papa', { options: undefined, unsent: lost(createdAt) }),
      ]),
    ];
    r.threads.useThreads.getState().set(asked(20), []);
    expect(box()).toBe('Teal, please');
    r.drafts.useDrafts.getState().setDraft(r.drafts.cardDraftKey('porch'), '');

    // A restart: the window's stores load again, from what it kept. The other tests' views read the first ones.
    const { drafts, threads, store } = r;
    vi.resetModules();
    try {
      r.drafts = await import('../../src/renderer/store/drafts');
      r.threads = await import('../../src/renderer/store/threads');
      r.store = await import('../../src/renderer/store/needs-you');
      r.threads.useThreads.getState().set(asked(20), []);
      expect(box()).toBe('');
      r.threads.useThreads.getState().set(asked(30), []);
      expect(box()).toBe('Teal, please');
      // Answered, its mark goes with its drafts.
      r.threads.useThreads.getState().set([], []);
      expect(Object.keys(r.drafts.useDrafts.getState().drafts).filter((k) => k.includes('porch'))).toEqual(
        [],
      );
    } finally {
      Object.assign(r, { drafts, threads, store });
    }
  });
});
