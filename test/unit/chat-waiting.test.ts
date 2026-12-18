// What waits on the person at the bottom of the majordomo's chat: compact boxes,
// answering one in the chat's own box, and the question folded under the message
// that asked it.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SENDER, type Agent, type ChatMessage, type QueuedMessage } from '../../src/shared/models';
import type { Ask, MessageThreads, ThreadSummary } from '../../src/shared/threads';
import { answersInWords, chatWaiting, withLinks } from '../../src/renderer/threads/threading';

const invoke = vi.fn();
vi.stubGlobal('window', { estate: { invoke } });
const stored = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
});
const r = {
  chatView: await import('../../src/renderer/chat/ChatView'),
  threadView: await import('../../src/renderer/threads/ThreadView'),
  chat: await import('../../src/renderer/store/chat'),
  threads: await import('../../src/renderer/store/threads'),
  view: await import('../../src/renderer/store/view'),
  agents: await import('../../src/renderer/store/agents'),
  drafts: await import('../../src/renderer/store/drafts'),
};
afterAll(() => vi.unstubAllGlobals());

const agent = (id: string, role: 'lead' | 'worker', name: string) =>
  ({ id, role, name, status: 'idle', engine: 'claude', permissionMode: 'default', roomId: null }) as Agent;
const LEAD = agent('lead', 'lead', 'Majordomo');
const WREN = agent('wren', 'worker', 'Wren');
Object.assign(r.agents.useAgents.getInitialState(), { agents: [LEAD, WREN], loaded: true });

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
const msg = (id: string, text: string): ChatMessage => ({
  id,
  agentId: 'lead',
  role: 'assistant',
  body: { type: 'assistant', text },
  createdAt: 1,
});
const link = (messageId: string, over: Partial<MessageThreads>): MessageThreads => ({
  messageId,
  threadIds: [],
  role: 'in',
  askIds: [],
  under: null,
  ...over,
});
const shed = { id: 'shed', issue: null, title: 'Fix the shed', roomId: null, createdAt: 0 };
const summary = (asks: Ask[]): ThreadSummary[] => [{ thread: shed, asks, latest: null, lastAt: 1 }];

describe('what a chat lists at its bottom', () => {
  const all = [
    ask('own'),
    ask('notice', { kind: 'notice', notice: 'The shed is locked.' } as Partial<Ask>),
    ask('app', { agentId: APP_SENDER }),
    ask('put', { agentId: 'wren', messageId: 'm1' }),
    ask('not-put', { agentId: 'wren' }),
    ask('on-its-way', { waitsOn: 'majordomo' }),
    ask('crew', { kind: 'crew', agentId: APP_SENDER, agentIds: ['wren'] } as Partial<Ask>),
    ask('live', { kind: 'permission', tool: 'Bash', input: {}, requestId: 'r' } as Partial<Ask>),
    ask('late', { kind: 'permission', tool: 'Bash', input: {}, requestId: 'r', late: true } as Partial<Ask>),
  ];
  const ids = (agentId: string, isLead: boolean) => chatWaiting(all, agentId, isLead).map((a) => a.id);

  it('in the majordomo’s: its own, the app’s and the agents’ it put to the person', () => {
    expect(ids('lead', true)).toEqual(['own', 'notice', 'app', 'put', 'late']);
  });

  it('in an agent’s, only its own, as before', () => {
    const wrens = all.map((a) => (a.agentId === 'wren' ? a : { ...a, agentId: 'other' }));
    expect(chatWaiting(wrens, 'wren', false).map((a) => a.id)).toEqual(['put', 'not-put']);
  });

  it('answers in words a question or a prompt that’s gone, not a notice or a live prompt', () => {
    expect(all.filter(answersInWords).map((a) => a.id)).toEqual([
      'own',
      'app',
      'put',
      'not-put',
      'on-its-way',
      'late',
    ]);
  });
});

describe('the majordomo’s chat', () => {
  const html = (who: Agent = LEAD) =>
    renderToStaticMarkup(createElement(r.chatView.ChatView, { agent: who }));
  const asks = [
    ask('pick', { options: ['Red', 'Blue'], messageId: 'm1' }),
    ask('words', { question: 'How tall is the shed?' }),
    ask('notice', { kind: 'notice', notice: 'The shed is locked.' } as Partial<Ask>),
  ];
  const seed = (drafts: Record<string, string> = {}, queued: QueuedMessage[] = []) => {
    Object.assign(r.chat.useChat.getInitialState(), {
      messages: { lead: [msg('m0', 'Hello.'), msg('m1', 'Red or blue for the shed?')] },
      threading: withLinks({}, [link('m1', { role: 'asks', askIds: ['pick'], threadIds: ['shed'] })]),
      loaded: { lead: true },
      queued: { lead: queued },
    });
    Object.assign(r.threads.useThreads.getInitialState(), { threads: summary(asks), loaded: true });
    Object.assign(r.view.useView.getInitialState(), { focusMessage: null, panel: null });
    Object.assign(r.drafts.useDrafts.getInitialState(), { drafts });
  };
  beforeEach(() => seed());

  /** The boxes at the bottom, in order, by what each says. */
  const boxes = (h: string): string[] => h.split('<div class="waiting-ask">').slice(1);

  it('lays each box out in two lines: what it asks, then what to do about it', () => {
    const [pick] = boxes(html());
    const [head, act] = pick!.split('<div class="waiting-ask-do">');
    // Cut short on screen, so said whole on hover.
    expect(head).toContain('<span class="waiting-ask-q" title="Which shed, pick?">Which shed, pick?</span>');
    expect(head).toMatch(/<button class="waiting-ask-thread"[^>]*>Fix the shed<\/button>/);
    expect(head).toContain('aria-label="Go to where it was asked"');
    expect(act).toContain('>Red</span>');
    expect(act).toContain('Answer in chat');
  });

  it('keeps an option to one line, with what it means on hover', () => {
    const q = {
      question: 'Which lock?',
      options: [{ label: 'Padlock', description: 'Cheap, and quick to fit' }],
    };
    Object.assign(r.threads.useThreads.getInitialState(), {
      threads: summary([
        ask('perm', {
          kind: 'permission',
          tool: 'AskUserQuestion',
          input: {},
          requestId: 'r',
          late: true,
          questions: [q],
        } as Partial<Ask>),
      ]),
    });
    const [perm] = boxes(html());
    expect(perm).toMatch(
      /<button[^>]*title="Cheap, and quick to fit"[^>]*><span class="question-label">Padlock<\/span><\/button>/,
    );
    expect(perm).not.toContain('question-desc');
  });

  it('shows each ask at its bottom compact: its buttons, not its form', () => {
    const [pick, words, notice] = boxes(html());
    expect(pick).toContain('>Red</span>');
    expect(pick).toContain('Answer in chat');
    expect(pick).not.toContain('Or type your own answer');
    expect(pick).not.toContain('<textarea');
    expect(words).toContain('How tall is the shed?');
    expect(words).toContain('Answer in chat');
    expect(words).not.toContain('<textarea');
    expect(notice).toContain('Got it');
    expect(notice).not.toContain('Answer in chat');
    // Said once, in its box's line.
    expect(notice!.split('>The shed is locked.<')).toHaveLength(2);
  });

  it('goes to where it was asked, or opens its thread when no message here asked it', () => {
    const [pick, words] = boxes(html());
    expect(pick).toContain('aria-label="Go to where it was asked"');
    expect(words).toContain('aria-label="Open its thread"');
  });

  it('folds the question under the message that asked it', () => {
    const h = html();
    const row = h.slice(h.indexOf('data-row="m1"'), h.indexOf('<div class="waiting-ask">'));
    expect(row).toMatch(/<details class="thread-ask waits"><summary class="thread-ask-q">/);
    expect(row).toContain('Which shed, pick?');
    expect(row).not.toMatch(/<details[^>]* open/);
    expect(h.slice(h.indexOf('data-row="m0"'), h.indexOf('data-row="m1"'))).not.toContain('thread-ask');
    // Under the message and its time, not on their line beside them.
    expect(row.indexOf('class="msg-side-time"')).toBeGreaterThan(-1);
    expect(row.indexOf('<details')).toBeGreaterThan(row.indexOf('class="msg-side-time"'));
  });

  it('answers a pinned ask in the chat’s box, with what’s typed for it', () => {
    seed({ [r.drafts.ANSWERING_KEY]: 'words', [r.drafts.cardDraftKey('words')]: 'Two metres', lead: 'Hi' });
    const h = html();
    expect(h).toContain('class="queue answering"');
    expect(h).toContain('How tall is the shed?</span>');
    expect(h).toContain('placeholder="Your answer… (Enter sends it, Esc stops answering)"');
    expect(h).toMatch(/<textarea[^>]*>Two metres<\/textarea>/);
  });

  it('messages the majordomo as before when the pinned ask isn’t waiting here', () => {
    seed({ [r.drafts.ANSWERING_KEY]: 'gone', lead: 'Hi' });
    const h = html();
    expect(h).not.toContain('class="queue answering"');
    expect(h).toMatch(/<textarea[^>]*>Hi<\/textarea>/);
    // Nor a notice: it isn't answered in words.
    seed({ [r.drafts.ANSWERING_KEY]: 'notice' });
    expect(html()).not.toContain('class="queue answering"');
  });

  it('keeps an agent’s chat as it was: whole forms, and no pin', () => {
    Object.assign(r.chat.useChat.getInitialState(), { messages: { wren: [] }, loaded: { wren: true } });
    Object.assign(r.threads.useThreads.getInitialState(), {
      threads: summary([ask('mine', { agentId: 'wren', question: 'Paint it?', messageId: 'm9' })]),
    });
    Object.assign(r.drafts.useDrafts.getInitialState(), { drafts: { [r.drafts.ANSWERING_KEY]: 'mine' } });
    const h = html(WREN);
    expect(h).not.toContain('waiting-ask');
    expect(h).toContain('Your answer to Wren');
    expect(h).not.toContain('class="queue answering"');
  });
});

describe('the ask inline', () => {
  const inline = (collapsed?: boolean) =>
    renderToStaticMarkup(createElement(r.threadView.AskInline, { ask: ask('a'), roomName: null, collapsed }));
  beforeEach(() => {
    Object.assign(r.threads.useThreads.getInitialState(), { threads: summary([ask('a')]), loaded: true });
  });

  it('is open in its thread and folded in the chat', () => {
    expect(inline()).toMatch(/^<div class="thread-ask waits">/);
    expect(inline(true)).toMatch(/^<details class="thread-ask waits">/);
  });

  it('isn’t in the chat once it no longer waits on the person', () => {
    Object.assign(r.threads.useThreads.getInitialState(), {
      threads: summary([ask('a', { waitsOn: 'majordomo' })]),
    });
    expect(inline(true)).toBe('');
  });
});

describe('answering in the chat', () => {
  const drafts = () => r.drafts.useDrafts.getState().drafts;
  beforeEach(() => {
    invoke.mockReset();
    r.drafts.useDrafts.setState({ drafts: {} });
  });

  it('pins one ask at a time, and lets go of it once it closes', () => {
    r.drafts.pinAsk('a');
    r.drafts.pinAsk('b');
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBe('b');
    r.drafts.useDrafts.getState().keepCards(['b']);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBe('b');
    r.drafts.useDrafts.getState().keepCards([]);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBeUndefined();
    r.drafts.pinAsk('b');
    r.drafts.unpinAsk();
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBeUndefined();
  });

  it('sends what’s typed for the ask as its answer, and puts it back if it didn’t go', async () => {
    const key = r.drafts.cardDraftKey('a');
    r.drafts.useDrafts.getState().setDraft(key, ' Two metres ');
    invoke.mockResolvedValueOnce(undefined);
    expect(await r.threads.sendAnswer('a')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('asks.answer', { id: 'a', answer: 'Two metres' });
    expect(drafts()[key]).toBeUndefined();
    r.drafts.useDrafts.getState().setDraft(key, 'Three');
    invoke.mockRejectedValueOnce(new Error('offline'));
    expect(await r.threads.sendAnswer('a')).toBe(false);
    expect(drafts()[key]).toBe('Three');
  });

  it('lets go of the chat’s box once its ask is answered, however it was answered', async () => {
    r.drafts.pinAsk('a');
    invoke.mockRejectedValueOnce(new Error('offline'));
    expect(await r.threads.answerAsk('a', 'Two metres')).toBe(false);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBe('a');
    invoke.mockResolvedValueOnce(undefined);
    expect(await r.threads.answerAsk('b', ['Yes'])).toBe(true);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBe('a');
    r.drafts.useDrafts.getState().setDraft(r.drafts.cardDraftKey('a'), 'Two metres');
    invoke.mockResolvedValueOnce(undefined);
    expect(await r.threads.sendAnswer('a')).toBe(true);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBeUndefined();
  });

  it('takes an answer back from the queue into the chat’s box, answering its ask again', async () => {
    const key = r.drafts.cardDraftKey('a');
    r.drafts.useDrafts.getState().setDraft(key, 'and more');
    invoke.mockResolvedValueOnce('Two metres');
    const q = { id: 'q', text: 'Two metres', answering: 'a' } as QueuedMessage;
    expect(await r.threads.takeBack('lead', q, ask('a', { waitsOn: 'majordomo' }), { inChat: true })).toBe(
      true,
    );
    expect(drafts()[key]).toBe('Two metres\nand more');
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBe('a');
  });

  it('takes one that isn’t answered in words back to Needs-you, as before', async () => {
    invoke.mockResolvedValueOnce('Got it');
    const q = { id: 'q', text: 'Got it', answering: 'n' } as QueuedMessage;
    const notice = ask('n', { kind: 'notice', notice: 'Locked.' } as Partial<Ask>);
    expect(await r.threads.takeBack('lead', q, notice, { inChat: true })).toBe(false);
    expect(drafts()[r.drafts.ANSWERING_KEY]).toBeUndefined();
    expect(r.view.useView.getState().panel).toBe('needs-you');
  });
});
