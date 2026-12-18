// Questions put to the person, the same way wherever they come from: an
// agent's AskUserQuestion prompt or the majordomo's ask_papa.

import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { formAnswer, pickedOf, type Question } from '../../shared/questions';
import { askBoxKey as boxKey, askPicksKey as picksKey, picksIn, useDrafts } from '../store/drafts';
import { Markdown } from './Markdown';

export function QuestionForm({
  questions,
  onAnswer,
  onSkip,
  note,
  draftId,
  compact,
}: {
  questions: Question[];
  /** One answer per question, in order. False if it didn't go. */
  onAnswer: (answers: string[]) => Promise<boolean | void>;
  onSkip?: () => Promise<void>;
  /** Shown under the buttons. */
  note?: string;
  /** The Needs-you ask it answers: what's typed in each question's box is kept as its draft until the ask closes. */
  draftId?: string;
  /**
   * Only its options, as one-line buttons that answer it (at the bottom of the majordomo’s chat),
   * each saying what it means on hover: a form that wants more than one click (several questions,
   * or several choices) shows nothing.
   */
  compact?: boolean;
}) {
  // On an ask, each box's words and picks are its draft itself, so whatever else puts them there (a reply taken back, a lost answer) shows at once.
  const drafted = useDrafts(
    useShallow((s) => (draftId ? questions.map((_, i) => s.drafts[boxKey(draftId, i)] ?? '') : [])),
  );
  const draftedPicks = useDrafts(
    useShallow((s) => (draftId ? questions.map((_, i) => s.drafts[picksKey(draftId, i)] ?? '') : [])),
  );
  const [ownChosen, setOwnChosen] = useState<string[][]>(() => questions.map(() => []));
  const chosen = draftId ? draftedPicks.map(picksIn) : ownChosen;
  const setChosen = (i: number, picks: string[]) =>
    draftId
      ? useDrafts.getState().setDraft(picksKey(draftId, i), picks.length ? JSON.stringify(picks) : '')
      : setOwnChosen((all) => all.map((c, j) => (j === i ? picks : c)));
  const [own, setOwn] = useState<string[]>(() => questions.map(() => ''));
  const others = draftId ? drafted : own;
  const setOther = (i: number, text: string) =>
    draftId
      ? useDrafts.getState().setDraft(boxKey(draftId, i), text)
      : setOwn((all) => all.map((o, j) => (j === i ? text : o)));
  const [busy, setBusy] = useState(false);
  // One question with one choice: an option answers it at once, as a button would.
  const oneClick = questions.length === 1 && !questions[0]!.multiSelect;

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const answers = questions.map((q, i) => formAnswer(q, chosen[i]!, others[i]!));
  const send = async () => {
    // On an ask, out of its form as it goes, as a reply box's: taken back from the queue, each answer comes back to its own question, picks and words (takeBack).
    const typed = draftId ? others : null;
    const picked = draftId ? chosen : null;
    typed?.forEach((_, i) => setOther(i, ''));
    picked?.forEach((_, i) => setChosen(i, []));
    const went = await onAnswer(answers);
    // It didn't go: the answers back, unless something new was typed or picked meanwhile.
    if (went === false && typed && picked)
      questions.forEach((_, i) => {
        const { drafts } = useDrafts.getState();
        if (drafts[boxKey(draftId!, i)] || drafts[picksKey(draftId!, i)]) return;
        setOther(i, typed[i]!);
        setChosen(i, picked[i]!);
      });
  };
  const ready = answers.every((a) => a !== '');

  const choose = (i: number, label: string) => {
    if (oneClick) return void run(() => onAnswer([label]));
    const q = questions[i]!;
    const was = pickedOf(q, chosen[i]!, others[i]!);
    // In the order offered, as Claude Code's own form gives them.
    const now = q.multiSelect
      ? q.options.map((o) => o.label).filter((l) => (l === label ? !was.includes(l) : was.includes(l)))
      : was[0] === label
        ? []
        : [label];
    setChosen(i, now);
    // One choice: picking an option replaces any typed answer, and typing replaces the option (pickedOf).
    if (!q.multiSelect) setOther(i, '');
  };

  const options = (q: Question, i: number) =>
    q.options.length > 0 && (
      <div className="question-options">
        {q.options.map((o, j) => {
          const on = pickedOf(q, chosen[i]!, others[i]!).includes(o.label);
          return (
            <button
              key={j}
              type="button"
              className={`question-option${on ? ' on' : ''}`}
              aria-pressed={oneClick ? undefined : on}
              disabled={busy}
              onClick={() => choose(i, o.label)}
              // Compact, a button stays one line: what it means shows on hover.
              title={compact ? o.description : undefined}
            >
              <span className="question-label">{o.label}</span>
              {o.description && !compact && <span className="question-desc">{o.description}</span>}
            </button>
          );
        })}
      </div>
    );

  if (compact) return oneClick ? options(questions[0]!, 0) || null : null;
  return (
    <form
      className="question"
      aria-label={questions.length > 1 ? 'Questions' : 'Question'}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void run(send);
      }}
    >
      {questions.map((q, i) => (
        <div key={i} className="question-item" role="group" aria-label={q.header ?? q.question}>
          <div className="question-text">
            {q.header && <span className="question-header">{q.header}</span>}
            <Markdown text={q.question} />
          </div>
          {q.multiSelect && <p className="question-hint muted">Choose any that apply.</p>}
          {options(q, i)}
          <input
            className="question-other"
            aria-label={`Your own answer to: ${q.question}`}
            value={others[i]}
            onChange={(e) => setOther(i, e.target.value)}
            placeholder={q.options.length > 0 ? 'Or type your own answer…' : 'Type an answer…'}
            maxLength={20_000}
          />
        </div>
      ))}
      <div className="question-actions">
        <button type="submit" className="btn primary small" disabled={busy || !ready}>
          {questions.length > 1 ? 'Send answers' : 'Answer'}
        </button>
        {onSkip && (
          <button type="button" className="btn small" disabled={busy} onClick={() => void run(onSkip)}>
            Skip
          </button>
        )}
      </div>
      {note && <p className="question-note muted">{note}</p>}
    </form>
  );
}
