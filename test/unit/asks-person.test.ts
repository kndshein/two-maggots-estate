import { describe, expect, it } from 'vitest';
import { asksPerson } from '../../src/core/lead/asks-person';

describe('asksPerson', () => {
  it.each([
    ['a sentence ending in "?"', 'Should I start QQ-4 now?'],
    ['a question in an earlier paragraph', 'Shall I go on with the footer?\n\nMoss is still on the header.'],
    ['a list item ending in "?"', 'Two things:\n\n- Moss is done.\n- Start Fern on QQ-7?'],
    ['a "?" after inline code', 'Run `npm ci`?'],
    ['a "?" inside emphasis', 'Is it **ready?**'],
    ['a "?" before a closing bracket', 'Go on (with QQ-4?) now.'],
  ])('counts %s', (_, text) => {
    expect(asksPerson(text)).toBe(true);
  });

  it.each([
    ['no question at all', 'Moss finished QQ-4. The PR is open.'],
    ['a "?" in a fenced code block', 'I ran:\n\n```\nwhat?\n```\n\nIt passed.'],
    ['a "?" in inline code', 'It matches `a?` now.'],
    ['a URL query string', 'See https://example.com/x?y=1 for it.'],
    ['a bare autolink ending in "?"', 'See <https://example.com/x?>.'],
    ['link text ending in "?"', 'Moss filed [Why is it slow?](https://example.com/1).'],
    ['a blockquote', 'Fern asked:\n\n> Should the footer be blue?\n\nI said yes.'],
    ['"straight" quotes', 'Fern asked "is it blue?" and I said yes.'],
    ['“curly” quotes', 'Fern asked “is it blue?” and I said yes.'],
    ['a path with "?"', 'The glob a?b matched two files.'],
  ])('does not count %s', (_, text) => {
    expect(asksPerson(text)).toBe(false);
  });
});
