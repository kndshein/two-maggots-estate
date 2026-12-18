// Half-typed messages, per chat, so switching agents (or restarting) doesn't
// lose them. Kept in this window's local storage: they never leave the PC.

import { create } from 'zustand';
import { splitAnswer } from '../../shared/questions';
import { askQuestions, type Ask } from '../../shared/threads';

const KEY = 'estate.drafts';

function load(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * Where a Needs-you card's half-typed reply is kept, beside the chats' drafts
 * (named from when only decisions had one). `part`: another box on it (a
 * form's later questions), dropped along with the card.
 */
const CARD = 'decision:';
export const cardDraftKey = (id: string, part?: number) =>
  `${CARD}${id}${part === undefined ? '' : `#${part}`}`;
/** The card a key is for (ids are UUIDs: no '#'). */
const cardOf = (key: string) => key.slice(CARD.length).split('#')[0]!;

/**
 * An answer to an ask, split as its form takes it: per question, the words
 * for its box and the options to pick (splitAnswer), each with its key. A
 * form's answers go a line a question (as the threads join them); any other
 * answer goes whole into the first box, as words.
 */
export function answerBoxes(
  ask: Ask,
  text: string,
): Array<{ key: string; text: string; picksKey: string; picks: string[] }> {
  const questions = askQuestions(ask);
  const lines = text.split('\n');
  const box = (i: number, words: string, picks: string[] = []) => ({
    key: askBoxKey(ask.id, i),
    text: words,
    picksKey: askPicksKey(ask.id, i),
    picks,
  });
  if (!questions || (questions.length > 1 && lines.length !== questions.length)) return [box(0, text)];
  const parts = questions.length > 1 ? lines : [text];
  return parts.map((line, i) => {
    const { chosen, other } = splitAnswer(questions[i]!, line);
    return box(i, other, chosen);
  });
}

/** Puts an answer to an ask back in its form (answerBoxes): its words before what's typed there, its picks where none are made (ones made since are newer). */
export function putAnswerBack(ask: Ask, text: string): void {
  const { drafts, setDraft } = useDrafts.getState();
  for (const b of answerBoxes(ask, text)) {
    if (b.text) setDraft(b.key, drafts[b.key] ? `${b.text}\n${drafts[b.key]}` : b.text);
    if (b.picks.length && !picksIn(drafts[b.picksKey]).length) setDraft(b.picksKey, JSON.stringify(b.picks));
  }
}

/** Whether an answer is in its ask's form as putAnswerBack puts it: `empty`, whether nothing is (typed or picked). */
export function answerInForm(
  drafts: Record<string, string>,
  ask: Ask,
  text: string,
): { back: boolean; empty: boolean } {
  const boxes = answerBoxes(ask, text);
  return {
    back: boxes.every(
      (b) =>
        (drafts[b.key] ?? '').includes(b.text) &&
        b.picks.every((p) => picksIn(drafts[b.picksKey]).includes(p)),
    ),
    empty: boxes.every((b) => !drafts[b.key] && !drafts[b.picksKey]),
  };
}

/** A box of an ask's (the `i`th question's on a form): the first shares the ask's own key. */
export const askBoxKey = (askId: string, i: number) => cardDraftKey(askId, i || undefined);
/** The options picked on an ask's form for its `i`th question, kept as its words are: a JSON list. */
export const askPicksKey = (askId: string, i: number) => `${CARD}${askId}#picks${i}`;
/** When the ask's lost answer (its `unsent`) was put back in its form, kept with its drafts so it's put back once. */
export const askBackKey = (askId: string) => `${CARD}${askId}#back`;
/** What's kept under an {@link askPicksKey}. */
export const picksIn = (kept: string | undefined): string[] => {
  try {
    const v: unknown = JSON.parse(kept ?? '[]');
    return Array.isArray(v) ? v.filter((l): l is string => typeof l === 'string') : [];
  } catch {
    return [];
  }
};

/** Where a thread's half-typed reply is kept (ThreadView's box). */
const THREAD = 'thread:';
export const threadDraftKey = (threadId: string) => `${THREAD}${threadId}`;
/** The thread a draft's key is for, if it's a thread's. */
export const draftThread = (key: string) => (key.startsWith(THREAD) ? key.slice(THREAD.length) : null);

/**
 * The ask the majordomo's chat box answers instead of messaging the majordomo ("Answer in chat"),
 * kept beside the drafts so it lasts as they do. What's typed goes in the ask's own box
 * (cardDraftKey), so it's the same half-typed answer wherever the ask shows.
 */
export const ANSWERING_KEY = 'answering';
export const pinAsk = (askId: string) => useDrafts.getState().setDraft(ANSWERING_KEY, askId);
export const unpinAsk = () => useDrafts.getState().setDraft(ANSWERING_KEY, '');

function save(drafts: Record<string, string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(drafts));
  } catch {
    // Storage full or unavailable: the draft still lives until the window closes.
  }
}

interface DraftState {
  /** By agent id, cardDraftKey, askPicksKey, askBackKey, threadDraftKey or ANSWERING_KEY. */
  drafts: Record<string, string>;
  setDraft(key: string, text: string): void;
  /** Drops the half-typed replies to cards no longer open, and the chat's pin on one. */
  keepCards(openIds: Iterable<string>): void;
}

export const useDrafts = create<DraftState>((set) => ({
  drafts: load(),
  setDraft: (key, text) =>
    set((s) => {
      const drafts = { ...s.drafts };
      if (text) drafts[key] = text;
      else delete drafts[key];
      save(drafts);
      return { drafts };
    }),
  keepCards: (openIds) =>
    set((s) => {
      const open = new Set(openIds);
      const closed = Object.keys(s.drafts).filter((k) => k.startsWith(CARD) && !open.has(cardOf(k)));
      const pinned = s.drafts[ANSWERING_KEY];
      if (pinned && !open.has(pinned)) closed.push(ANSWERING_KEY);
      if (!closed.length) return s;
      const drafts = { ...s.drafts };
      for (const k of closed) delete drafts[k];
      save(drafts);
      return { drafts };
    }),
}));
