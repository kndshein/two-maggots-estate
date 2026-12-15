import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '../../src/shared/models';

const decision = (id: string, over: object = {}): NeedsYouItem => ({
  id,
  agentId: 'lead',
  kind: 'decision',
  room: null,
  question: `${id}?`,
  createdAt: 1,
  resolvedAt: null,
  ...over,
});

describe('the window’s Needs-you list', () => {
  let useNeedsYou: (typeof import('../../src/renderer/store/needs-you'))['useNeedsYou'];
  let drafts: typeof import('../../src/renderer/store/drafts');

  beforeAll(async () => {
    // The renderer reads the preload API as it loads.
    vi.stubGlobal('window', { estate: {} });
    ({ useNeedsYou } = await import('../../src/renderer/store/needs-you'));
    drafts = await import('../../src/renderer/store/drafts');
    return () => vi.unstubAllGlobals();
  });

  it('holds what waits on the person, and keeps every open decision for the chat', () => {
    const { setDraft } = drafts.useDrafts.getState();
    for (const id of ['merge', 'colour', 'gone']) setDraft(drafts.cardDraftKey(id), `About ${id}`);

    useNeedsYou
      .getState()
      .setItems([
        decision('merge', { answeredAt: 2, inHand: true }),
        decision('colour', { answeredAt: 2 }),
        decision('sign'),
      ]);

    const { items, openDecisions } = useNeedsYou.getState();
    // Answered but with nobody on it waits on them again.
    expect(items.map((i) => i.id)).toEqual(['colour', 'sign']);
    expect([...openDecisions.keys()]).toEqual(['merge', 'colour', 'sign']);
    // Away for now: what they'd begun to write is still there when it returns.
    expect(Object.keys(drafts.useDrafts.getState().drafts)).toEqual([
      drafts.cardDraftKey('merge'),
      drafts.cardDraftKey('colour'),
    ]);
  });

  it('keeps a reply begun on any card for as long as that’s open', () => {
    const { setDraft } = drafts.useDrafts.getState();
    const said = (id: string): NeedsYouItem => ({
      id,
      agentId: 'pip',
      kind: 'done',
      createdAt: 1,
      resolvedAt: null,
    });
    useNeedsYou.getState().setItems([said('swept'), said('painted')]);
    for (const id of ['swept', 'painted']) setDraft(drafts.cardDraftKey(id), `About ${id}`);
    setDraft('pip', 'In its chat');
    useNeedsYou.getState().setItems([said('painted')]);
    expect(drafts.useDrafts.getState().drafts).toEqual({
      [drafts.cardDraftKey('painted')]: 'About painted',
      pip: 'In its chat',
    });
  });
});

describe('a Needs-you card', () => {
  let card: (over: object) => string;

  beforeAll(async () => {
    vi.stubGlobal('window', { estate: {} });
    const { NeedsYouCard } = await import('../../src/renderer/needs-you/NeedsYouView');
    const { useAgents } = await import('../../src/renderer/store/agents');
    // Rendered on a server, as here, a store's hooks give its first state.
    Object.assign(useAgents.getInitialState(), {
      agents: [{ id: 'pip', name: 'Pip', role: 'worker', engine: 'claude', roomId: null, status: 'idle' }],
    });
    card = (over) =>
      renderToStaticMarkup(
        createElement(NeedsYouCard, {
          item: { id: 'i', agentId: 'pip', createdAt: 1, resolvedAt: null, ...over } as NeedsYouItem,
        }),
      );
    return () => vi.unstubAllGlobals();
  });

  it('takes a reply to finished work, all of which it shows, and to an error', () => {
    const done = card({ kind: 'done', summary: `${'Swept. '.repeat(2000)}All of it.` });
    expect(done).toContain('All of it.');
    expect(done).toContain('aria-label="Your reply to Pip"');
    expect(done).not.toContain('Needs an answer');
    expect(card({ kind: 'error', message: 'API Error' })).toContain('aria-label="Your reply to Pip"');
    // Archived: nobody is there to read one.
    expect(card({ kind: 'done', summary: 'Swept.', agentId: 'gone' })).not.toContain('<textarea');
  });

  it('puts what an agent needs answered first', () => {
    const html = card({ kind: 'done', asks: 'Blue or green?', summary: 'I painted the gate.' });
    expect(html).toContain('Needs an answer');
    expect(html.indexOf('Blue or green?')).toBeLessThan(html.indexOf('I painted the gate.'));
  });

  it('says when a reply never went, with its words', () => {
    const unsent = { text: 'Green', reason: 'the app closed while it was queued', createdAt: 2 };
    const html = card({ kind: 'done', summary: 'Swept.', unsent });
    expect(html).toContain('wasn&#x27;t sent (the app closed while it was queued)');
    expect(html).toContain('Green');
  });

  it('says a decision’s Dismiss sends no answer, as its box would (ME-203)', () => {
    const tip = 'title="Closes this card without sending an answer"';
    const decision = card({ kind: 'decision', room: null, question: 'Blue or green?' });
    expect(decision).toMatch(new RegExp(`<button[^>]*${tip}[^>]*>Dismiss</button>`));
    // Finished work has no answer to hold back.
    expect(card({ kind: 'done', summary: 'Swept.' })).not.toContain(tip);
  });

  it('says when the answer to questions goes as a message, as nothing waits on them', () => {
    const asks = {
      kind: 'permission',
      requestId: 'r',
      tool: 'AskUserQuestion',
      input: {},
      questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }] }],
    };
    expect(card(asks)).toContain('Which database?');
    expect(card(asks)).not.toContain('goes to it as a message');
    expect(card({ ...asks, late: true })).toContain('goes to it as a message');
  });
});
