import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, ChatMessage, MessageBody } from '../../src/shared/models';
import type { Ask, MessageThreads, ThreadSummary } from '../../src/shared/threads';
import { firstDrawn, newestShown, SHOWN_PAGE } from '../../src/renderer/chat/transcript';
import {
  drawnHeaders,
  openAsks,
  pinnedBefore,
  withLinks,
  type ChatThreading,
} from '../../src/renderer/threads/threading';

type Renderer = {
  chatView: typeof import('../../src/renderer/chat/ChatView');
  chat: typeof import('../../src/renderer/store/chat');
  threads: typeof import('../../src/renderer/store/threads');
  view: typeof import('../../src/renderer/store/view');
};

// Loaded as the file is, not in a hook: under a full run's load, loading the renderer's views can
// outlast a hook's timeout, and collecting a file has none.
// The renderer reads the preload API, and local storage for drafts, as it loads.
vi.stubGlobal('window', { estate: { invoke: vi.fn() } });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
const r: Renderer = {
  chatView: await import('../../src/renderer/chat/ChatView'),
  chat: await import('../../src/renderer/store/chat'),
  threads: await import('../../src/renderer/store/threads'),
  view: await import('../../src/renderer/store/view'),
};
afterAll(() => vi.unstubAllGlobals());

const msg = (id: string, body: MessageBody, createdAt: number): ChatMessage => ({
  id,
  agentId: 'lead',
  role: body.type === 'user' ? 'user' : 'assistant',
  body,
  createdAt,
});
const link = (messageId: string, over: Partial<MessageThreads> = {}): MessageThreads => ({
  messageId,
  threadIds: [],
  role: 'in',
  askIds: [],
  under: null,
  ...over,
});
const ask = (id: string, over: Partial<Ask> = {}): Ask =>
  ({
    kind: 'question',
    question: `Which shed, ${id}?`,
    id,
    agentId: 'lead',
    threadId: 'shed',
    createdAt: 1,
    resolvedAt: null,
    waitsOn: 'papa',
    ...over,
  }) as Ask;

// A long chat: the majordomo asked about the shed 1,000 messages back, and once more at m1050.
const TOTAL = 1_100;
const messages = Array.from({ length: TOTAL }, (_, i) =>
  msg(`m${i}`, { type: 'assistant', text: `Note ${i}` }, i),
);
const threading: ChatThreading = withLinks({}, [
  link('m100', { role: 'asks', askIds: ['a-old'], threadIds: ['shed'] }),
  link('m101', { threadIds: ['shed'] }),
  link('m400', { role: 'asks', askIds: ['a-done'], threadIds: ['shed'] }),
  link('m1050', { role: 'asks', askIds: ['a-new'], threadIds: ['shed'] }),
]);
const shed = { id: 'shed', issue: null, title: 'Fix the shed', roomId: null, createdAt: 0 };
// a-done is closed: it's not among the open asks.
const summaries: ThreadSummary[] = [
  { thread: shed, asks: [ask('a-old'), ask('a-new')], latest: null, lastAt: 1 },
];
const open = openAsks(summaries);
const windowStart = newestShown(TOTAL);

describe('messages waiting on the person from before the chat’s window', () => {
  it('draws them, with gaps for what isn’t drawn, not every message since', () => {
    const pinned = pinnedBefore(messages, windowStart, threading, open);
    expect(pinned.rows).toEqual([
      { kind: 'gap', count: 100, from: 'm0' },
      { kind: 'message', message: messages[100] },
      { kind: 'gap', count: windowStart - 101, from: 'm101' },
    ]);
    expect([...pinned.ids]).toEqual(['m100']);
    // One in the window is drawn there, not again above it.
    expect(pinnedBefore(messages, 1051, threading, open).ids.has('m1050')).toBe(true);
    expect(pinnedBefore(messages, 1050, threading, open).ids.has('m1050')).toBe(false);
  });

  it('leaves no gap between waiting messages one after the other, nor above one first in the chat', () => {
    const near = withLinks(threading, [
      link('m0', { role: 'updates', askIds: ['a-old'], threadIds: ['shed'] }),
      link('m101', { role: 'asks', askIds: ['a-new'], threadIds: ['shed'] }),
    ]);
    expect(pinnedBefore(messages, 102, near, open).rows.map((row) => row.kind)).toEqual([
      'message',
      'gap',
      'message',
      'message',
    ]);
  });

  it('draws nothing above the window when nothing before it waits', () => {
    expect(pinnedBefore(messages, windowStart, threading, new Map()).rows).toEqual([]);
  });

  it('gives each pinned message its thread’s tab, a gap ending the run', () => {
    const pinned = pinnedBefore(messages, windowStart, threading, open);
    const headers = drawnHeaders(pinned, messages.slice(windowStart), threading);
    expect(headers.get('m100')).toBe('shed');
    expect(headers.get('m1050')).toBe('shed');
  });

  it('jumps to a pinned message without drawing every message since', () => {
    const pinned = pinnedBefore(messages, windowStart, threading, open);
    expect(firstDrawn(windowStart, 100, true, pinned.ids.has('m100'))).toBe(windowStart);
    // One that doesn't wait is drawn from, as before.
    expect(firstDrawn(windowStart, 400, true, pinned.ids.has('m400'))).toBe(400);
  });
});

describe('the majordomo’s chat drawing them', () => {
  const lead = {
    id: 'lead',
    role: 'lead',
    name: 'Majordomo',
    status: 'idle',
    engine: 'claude',
    permissionMode: 'default',
  } as Agent;
  const html = () => renderToStaticMarkup(createElement(r.chatView.ChatView, { agent: lead }));
  const drawn = (h: string) => [...h.matchAll(/data-row="([^"]+)"/g)].map((m) => m[1]);
  const markers = (h: string) => [...h.matchAll(/>([\d,]+) earlier messages?</g)].map((m) => m[1]);

  beforeEach(() => {
    Object.assign(r.chat.useChat.getInitialState(), {
      messages: { lead: messages },
      threading,
      loaded: { lead: true },
    });
    Object.assign(r.threads.useThreads.getInitialState(), { threads: summaries, loaded: true });
    Object.assign(r.view.useView.getInitialState(), { focusMessage: null, panel: null });
  });

  it('draws a page and the one waiting 1,000 messages back, with its markers', () => {
    const h = html();
    const rows = drawn(h);
    expect(rows).toHaveLength(TOTAL - windowStart + 1);
    expect(rows[0]).toBe('m100');
    expect(rows[1]).toBe(`m${windowStart}`);
    expect(markers(h)).toEqual(['100', (windowStart - 101).toLocaleString()]);
    expect(h).not.toContain('Show earlier messages</button>');
    expect(rows.length).toBeLessThan(SHOWN_PAGE * 1.5 + 1);
  });

  it('jumping to it doesn’t widen the window; jumping to one that doesn’t wait does', () => {
    Object.assign(r.view.useView.getInitialState(), { focusMessage: 'm100' });
    expect(drawn(html())).toHaveLength(TOTAL - windowStart + 1);
    Object.assign(r.view.useView.getInitialState(), { focusMessage: 'm400' });
    expect(drawn(html())).toHaveLength(TOTAL - 400 + 1);
  });

  it('keeps Show earlier as it was when nothing earlier waits', () => {
    Object.assign(r.threads.useThreads.getInitialState(), { threads: [], loaded: true });
    const h = html();
    expect(drawn(h)).toHaveLength(TOTAL - windowStart);
    expect(h).toContain('Show earlier messages</button>');
    expect(markers(h)).toEqual([]);
  });
});
