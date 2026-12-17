// Questions put to the person: an agent's (Claude Code's AskUserQuestion,
// which reaches the app as a permission prompt) and the majordomo's ask_papa.
// Both show the same way, and an answer is one string per question.

/** The tool Claude Code asks the person questions with. */
export const ASK_TOOL = 'AskUserQuestion';

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  /** A short label for it, like "Auth method". */
  header?: string;
  options: QuestionOption[];
  /** Several options may be chosen: the answer joins them with ", ". */
  multiSelect?: boolean;
}

/** Joins the options chosen for a multi-select question, as Claude Code expects. */
export const joinChoices = (labels: string[]): string => labels.join(', ');

/**
 * The options a question has picked, as its answer sees them: with one choice,
 * words in its box take the place of the option (whoever put them there: the
 * person, or a lost answer put back).
 */
export const pickedOf = (q: Question, chosen: string[], other: string) =>
  q.multiSelect || !other.trim() ? chosen : [];

/** The answer a question's form gives: the options picked, and the person's own words after them. */
export function formAnswer(q: Question, chosen: string[], other: string): string {
  return joinChoices([...pickedOf(q, chosen, other), ...(other.trim() ? [other.trim()] : [])]);
}

/**
 * An answer the form gave, back as its picks and words ({@link formAnswer}
 * of them gives it again): the options it starts with, in the order offered,
 * and the rest as words. Words that read as an option are that option, the
 * same answer either way.
 */
export function splitAnswer(q: Question, answer: string): { chosen: string[]; other: string } {
  if (!q.multiSelect)
    return q.options.some((o) => o.label === answer)
      ? { chosen: [answer], other: '' }
      : { chosen: [], other: answer };
  const chosen: string[] = [];
  let rest = answer;
  for (const { label } of q.options) {
    if (rest === label) return { chosen: [...chosen, label], other: '' };
    if (rest.startsWith(`${label}, `)) {
      chosen.push(label);
      rest = rest.slice(label.length + 2);
    }
  }
  return { chosen, other: rest };
}

/** The questions of an AskUserQuestion call, or null if its input isn't one. */
export function askedQuestions(tool: string, input: unknown): Question[] | null {
  if (tool !== ASK_TOOL || !input || typeof input !== 'object') return null;
  const raw = (input as { questions?: unknown }).questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: Question[] = [];
  for (const q of raw) {
    if (!q || typeof q !== 'object') return null;
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== 'string' || !question.trim()) return null;
    const opts = Array.isArray(options)
      ? options.flatMap((o): QuestionOption[] => {
          if (!o || typeof o !== 'object') return [];
          const { label, description } = o as Record<string, unknown>;
          if (typeof label !== 'string' || !label) return [];
          return [{ label, ...(typeof description === 'string' && description ? { description } : {}) }];
        })
      : [];
    questions.push({
      question,
      ...(typeof header === 'string' && header ? { header } : {}),
      options: opts,
      ...(multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

/**
 * The input to send back with the answers (question text → answer), as
 * Claude Code's AskUserQuestion takes it. Throws unless every question has a
 * non-empty answer.
 */
export function withAnswers(
  input: unknown,
  questions: Question[],
  answers: string[],
): Record<string, unknown> {
  if (answers.length !== questions.length) {
    throw new Error(`Give one answer per question (${questions.length}).`);
  }
  const byText: Record<string, string> = {};
  questions.forEach((q, i) => {
    const a = answers[i]?.trim();
    if (!a) throw new Error(`The answer to “${q.question}” is empty.`);
    byText[q.question] = a;
  });
  return { ...(input as Record<string, unknown>), answers: byText };
}

/** Whether an allowed prompt's input carries answers (from withAnswers). */
export function hasAnswers(input: unknown): boolean {
  const answers = (input as { answers?: unknown } | null | undefined)?.answers;
  return !!answers && typeof answers === 'object' && Object.keys(answers).length > 0;
}
