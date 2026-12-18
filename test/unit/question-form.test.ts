import * as React from 'react';
import type { ReactElement } from 'react';
import { afterAll, describe, expect, it, vi } from 'vitest';

/** Hooks as a component called outside a render reads them: state as it starts, stores as they are. */
const hooks = {
  useState: <T>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
  useSyncExternalStore: <T>(_subscribe: unknown, get: () => T) => get(),
  useRef: <T>(current: T) => ({ current }),
  useCallback: <T>(fn: T) => fn,
  useMemo: <T>(make: () => T) => make(),
  useDebugValue: () => {},
};
const internals = (React as unknown as Record<string, { H: unknown }>)[
  '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE'
]!;

type Renderer = {
  form: typeof import('../../src/renderer/chat/QuestionForm');
  drafts: typeof import('../../src/renderer/store/drafts');
  threads: typeof import('../../src/renderer/store/threads');
};
const invoke = vi.fn();

// Loaded as the file is, not in a hook: under a full run's load, loading the renderer's views can
// outlast a hook's timeout, and collecting a file has none.
internals.H = hooks;
const store = new Map<string, string>();
vi.stubGlobal('window', { estate: { invoke } });
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
});
const r: Renderer = {
  form: await import('../../src/renderer/chat/QuestionForm'),
  drafts: await import('../../src/renderer/store/drafts'),
  threads: await import('../../src/renderer/store/threads'),
};

afterAll(() => {
  internals.H = null;
});

describe('an ask’s question form', () => {
  it('takes the words out of its box as they go, so taken back they’re there once, and puts them back if they didn’t go', async () => {
    const key = r.drafts.cardDraftKey('gate');
    const box = () => r.drafts.useDrafts.getState().drafts[key] ?? '';
    r.drafts.useDrafts.getState().setDraft(key, 'Teal, if there’s any left');
    let went!: (ok: boolean) => void;
    const onAnswer = vi.fn(() => new Promise<boolean>((resolve) => (went = resolve)));
    const submit = () => {
      const form = r.form.QuestionForm({
        questions: [{ question: 'Which colour?', options: [{ label: 'Red' }] }],
        onAnswer,
        draftId: 'gate',
      }) as ReactElement<{ onSubmit: (e: { preventDefault(): void }) => void }>;
      form.props.onSubmit({ preventDefault: () => {} });
    };

    submit();
    expect(onAnswer).toHaveBeenLastCalledWith(['Teal, if there’s any left']);
    expect(box()).toBe('');
    went(true);
    await Promise.resolve();
    // Queued behind the majordomo's reply, then taken back to edit.
    invoke.mockResolvedValue('Teal, if there’s any left');
    const q = { id: 'q1', text: 'Teal, if there’s any left', from: null, queuedAt: 1, answering: 'gate' };
    await r.threads.takeBack('lead', q, { id: 'gate', kind: 'question' } as never);
    expect(box()).toBe('Teal, if there’s any left');

    submit();
    expect(box()).toBe('');
    went(false);
    await vi.waitFor(() => expect(box()).toBe('Teal, if there’s any left'));
  });

  it('takes back each answer of a form to its own question, the options it picked picked again and only its own words in the box', async () => {
    const questions = [
      { question: 'Which wood?', multiSelect: true, options: [{ label: 'Oak' }, { label: 'Pine' }] },
      { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Teal' }] },
    ];
    const ask = { id: 'shed', kind: 'permission', questions } as never;
    const { setDraft } = r.drafts.useDrafts.getState();
    const drafts = () => r.drafts.useDrafts.getState().drafts;
    const picks = (i: number) => r.drafts.picksIn(drafts()[r.drafts.askPicksKey('shed', i)]);
    const box = (i: number) => drafts()[r.drafts.askBoxKey('shed', i)] ?? '';
    setDraft(r.drafts.askPicksKey('shed', 0), JSON.stringify(['Oak', 'Pine']));
    setDraft(r.drafts.askBoxKey('shed', 0), 'and cedar');
    setDraft(r.drafts.askPicksKey('shed', 1), JSON.stringify(['Teal']));
    const onAnswer = vi.fn(() => Promise.resolve(true));
    const submit = () =>
      (
        r.form.QuestionForm({ questions, onAnswer, draftId: 'shed' }) as ReactElement<{
          onSubmit: (e: { preventDefault(): void }) => void;
        }>
      ).props.onSubmit({ preventDefault: () => {} });

    submit();
    expect(onAnswer).toHaveBeenLastCalledWith(['Oak, Pine, and cedar', 'Teal']);
    expect([picks(0), picks(1), box(0)]).toEqual([[], [], '']);
    await Promise.resolve();
    // The threads join a form's answers a line a question.
    invoke.mockResolvedValue('Oak, Pine, and cedar\nTeal');
    const q = { id: 'q2', text: 'Oak, Pine, and cedar\nTeal', from: null, queuedAt: 1, answering: 'shed' };
    await r.threads.takeBack('lead', q, ask);
    expect([picks(0), box(0), picks(1), box(1)]).toEqual([['Oak', 'Pine'], 'and cedar', ['Teal'], '']);
    submit();
    expect(onAnswer).toHaveBeenLastCalledWith(['Oak, Pine, and cedar', 'Teal']);
  });

  it('keeps the options picked since when an answer is taken back, and puts back its picks only where none are', async () => {
    const questions = [
      { question: 'Which wood?', options: [{ label: 'Oak' }, { label: 'Pine' }] },
      { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Teal' }] },
    ];
    const ask = { id: 'porch', kind: 'permission', questions } as never;
    const drafts = () => r.drafts.useDrafts.getState().drafts;
    const picks = (i: number) => r.drafts.picksIn(drafts()[r.drafts.askPicksKey('porch', i)]);
    // Picked after the answer was queued.
    r.drafts.useDrafts.getState().setDraft(r.drafts.askPicksKey('porch', 0), JSON.stringify(['Pine']));
    invoke.mockResolvedValue('Oak\nTeal');
    const q = { id: 'q3', text: 'Oak\nTeal', from: null, queuedAt: 1, answering: 'porch' };
    await r.threads.takeBack('lead', q, ask);
    expect([picks(0), picks(1)]).toEqual([['Pine'], ['Teal']]);
  });
});
