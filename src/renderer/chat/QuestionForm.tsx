// Questions put to the person, the same way wherever they come from: an
// agent's AskUserQuestion prompt or the majordomo's ask_papa.

import { useEffect, useState } from 'react';
import { joinChoices, type Question } from '../../shared/questions';
import { cardDraftKey, useDrafts } from '../store/drafts';
import { Markdown } from './Markdown';

interface Pick {
  chosen: string[];
  other: string;
}

/** The answer a pick gives: the options chosen, and the person's own words after them. */
function answerOf(p: Pick): string {
  return joinChoices([...p.chosen, ...(p.other.trim() ? [p.other.trim()] : [])]);
}

/** A question's box on an ask: the first shares the ask's own key, where a reply taken back from the queue lands (ChatView). */
const boxKey = (id: string, i: number) => cardDraftKey(id, i || undefined);

export function QuestionForm({
  questions,
  onAnswer,
  onSkip,
  note,
  draftId,
}: {
  questions: Question[];
  /** One answer per question, in order. */
  onAnswer: (answers: string[]) => Promise<void>;
  onSkip?: () => Promise<void>;
  /** Shown under the buttons. */
  note?: string;
  /** The Needs-you ask it answers: what's typed in each question's box is kept as its draft until the ask closes. */
  draftId?: string;
}) {
  const [picks, setPicks] = useState<Pick[]>(() => {
    const drafts = useDrafts.getState().drafts;
    return questions.map((_, i) => ({
      chosen: [],
      other: (draftId && drafts[boxKey(draftId, i)]) || '',
    }));
  });
  useEffect(() => {
    if (!draftId) return;
    const { drafts, setDraft } = useDrafts.getState();
    picks.forEach((p, i) => {
      const key = boxKey(draftId, i);
      if ((drafts[key] ?? '') !== p.other) setDraft(key, p.other);
    });
  }, [picks, draftId]);
  const [busy, setBusy] = useState(false);
  // One question with one choice: an option answers it at once, as a button would.
  const oneClick = questions.length === 1 && !questions[0]!.multiSelect;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const answers = picks.map(answerOf);
  const ready = answers.every((a) => a !== '');

  const choose = (i: number, label: string) => {
    if (oneClick) return void run(() => onAnswer([label]));
    setPicks((all) =>
      all.map((p, j) => {
        if (j !== i) return p;
        if (questions[i]!.multiSelect) {
          // In the order offered, as Claude Code's own form gives them.
          const chosen = questions[i]!.options.map((o) => o.label).filter((l) =>
            l === label ? !p.chosen.includes(l) : p.chosen.includes(l),
          );
          return { ...p, chosen };
        }
        // One choice: picking an option replaces any typed answer, and the reverse.
        return { chosen: p.chosen[0] === label ? [] : [label], other: '' };
      }),
    );
  };
  const type = (i: number, other: string) =>
    setPicks((all) =>
      all.map((p, j) =>
        j !== i ? p : { chosen: questions[i]!.multiSelect || !other.trim() ? p.chosen : [], other },
      ),
    );

  return (
    <form
      className="question"
      aria-label={questions.length > 1 ? 'Questions' : 'Question'}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void run(() => onAnswer(answers));
      }}
    >
      {questions.map((q, i) => (
        <div key={i} className="question-item" role="group" aria-label={q.header ?? q.question}>
          <div className="question-text">
            {q.header && <span className="question-header">{q.header}</span>}
            <Markdown text={q.question} />
          </div>
          {q.multiSelect && <p className="question-hint muted">Choose any that apply.</p>}
          {q.options.length > 0 && (
            <div className="question-options">
              {q.options.map((o, j) => {
                const on = picks[i]!.chosen.includes(o.label);
                return (
                  <button
                    key={j}
                    type="button"
                    className={`question-option${on ? ' on' : ''}`}
                    aria-pressed={oneClick ? undefined : on}
                    disabled={busy}
                    onClick={() => choose(i, o.label)}
                  >
                    <span className="question-label">{o.label}</span>
                    {o.description && <span className="question-desc">{o.description}</span>}
                  </button>
                );
              })}
            </div>
          )}
          <input
            className="question-other"
            aria-label={`Your own answer to: ${q.question}`}
            value={picks[i]!.other}
            onChange={(e) => type(i, e.target.value)}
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
