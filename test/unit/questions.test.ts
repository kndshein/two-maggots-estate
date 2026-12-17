import { describe, expect, it } from 'vitest';
import {
  askedQuestions,
  formAnswer,
  hasAnswers,
  splitAnswer,
  withAnswers,
  type Question,
} from '../../src/shared/questions';

const input = {
  questions: [
    {
      question: 'Which database?',
      header: 'DB',
      options: [{ label: 'Postgres', description: 'Usual' }, { label: 'SQLite' }],
      multiSelect: false,
    },
    { question: 'Which checks?', options: [{ label: 'Lint' }, { label: 'Tests' }], multiSelect: true },
  ],
};

describe('questions', () => {
  it('reads AskUserQuestion’s questions, and nothing else', () => {
    expect(askedQuestions('AskUserQuestion', input)).toEqual([
      {
        question: 'Which database?',
        header: 'DB',
        options: [{ label: 'Postgres', description: 'Usual' }, { label: 'SQLite' }],
      },
      { question: 'Which checks?', options: [{ label: 'Lint' }, { label: 'Tests' }], multiSelect: true },
    ]);
    expect(askedQuestions('Bash', input)).toBeNull();
    expect(askedQuestions('AskUserQuestion', { questions: [] })).toBeNull();
    expect(askedQuestions('AskUserQuestion', { questions: [{ question: '' }] })).toBeNull();
  });

  it('answers each question by its text, and needs every answer', () => {
    const qs = askedQuestions('AskUserQuestion', input)!;
    const out = withAnswers(input, qs, [' Postgres ', 'Lint, Tests']);
    expect(out).toEqual({
      ...input,
      answers: { 'Which database?': 'Postgres', 'Which checks?': 'Lint, Tests' },
    });
    expect(hasAnswers(out)).toBe(true);
    expect(hasAnswers(input)).toBe(false);
    expect(() => withAnswers(input, qs, ['Postgres'])).toThrow(/one answer per question/);
    expect(() => withAnswers(input, qs, ['Postgres', '  '])).toThrow(/is empty/);
  });
});

describe('an answer back on its form', () => {
  const wood = { question: 'Which wood?', multiSelect: true, options: [{ label: 'Oak' }, { label: 'Pine' }] };
  const colour = { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Teal' }] };

  it('picks the options it starts with and keeps the rest as words, giving the same answer again', () => {
    const cases: Array<[Question, string, string[], string]> = [
      [wood, 'Oak, Pine', ['Oak', 'Pine'], ''],
      [wood, 'Pine, and cedar', ['Pine'], 'and cedar'],
      [wood, 'Cedar, Oak', [], 'Cedar, Oak'],
      [colour, 'Teal', ['Teal'], ''],
      [colour, 'Teal, if there’s any', [], 'Teal, if there’s any'],
    ];
    for (const [q, answer, chosen, other] of cases) {
      expect(splitAnswer(q, answer)).toEqual({ chosen, other });
      expect(formAnswer(q, chosen, other)).toBe(answer);
    }
  });
});
