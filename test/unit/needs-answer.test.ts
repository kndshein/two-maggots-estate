import { describe, expect, it } from 'vitest';
import { NEEDS_ANSWER, needsAnswer } from '../../src/shared/needs-answer';

describe('needsAnswer', () => {
  it('reads the question from its line', () => {
    expect(needsAnswer('Built it.\n\nNeeds an answer: Should the banner be blue?')).toBe(
      'Should the banner be blue?',
    );
  });

  it.each([
    '**Needs an answer:** Blue or green?',
    '**Needs an answer**: Blue or green?',
    '**Needs an answer: Blue or green?**',
    '- Needs an answer: Blue or green?',
    '> needs an answer: Blue or green?',
    '1. Needs an answer: Blue or green?',
    '### Needs an answer:\n\nBlue or green?',
    'Needs an answer:\r\nBlue or green?\r\nThanks.',
  ])('takes it however it is marked up: %j', (text) => {
    expect(needsAnswer(text)).toBe('Blue or green?');
  });

  it('takes several, each once', () => {
    expect(
      needsAnswer(
        'Needs an answer: Which colour?\nNeeds an answer: Which size?\nNeeds an answer: Which size?',
      ),
    ).toBe('Which colour?\nWhich size?');
  });

  it.each([
    'All done. Does that help?',
    'This needs an answer: maybe later.',
    'Needs an answer: none',
    'Needs an answer: N/A.',
    'Needs an answer:',
    '```\nNeeds an answer: in an example?\n```',
    '~~~~\n```\nNeeds an answer: nested?\n```\n~~~~',
  ])('finds none in %j', (text) => {
    expect(needsAnswer(text)).toBeUndefined();
  });

  it('is what agents are told to write', () => {
    expect(NEEDS_ANSWER).toContain('"Needs an answer: <');
  });
});
