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
