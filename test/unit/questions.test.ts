import { describe, expect, it } from 'vitest';
import { askedQuestions, hasAnswers, withAnswers } from '../../src/shared/questions';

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
