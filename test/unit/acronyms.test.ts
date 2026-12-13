import { describe, expect, it } from 'vitest';
import { acronyms } from '../../src/renderer/rooms/acronyms';

const of = (...names: string[]) => [...acronyms(names.map((name, i) => ({ id: `r${i}`, name }))).values()];

describe('acronyms', () => {
  it('takes three initials, an initial and two letters, or three letters', () => {
    expect(of('Wobbly Teapot Studio', 'Moonbeam Pickles', 'Snorkelby')).toEqual(['WTS', 'MPI', 'SNO']);
  });

  it('splits camelCase and dashes into words', () => {
    expect(of('twoMaggots', 'two-maggots-estate')).toEqual(['TMA', 'TME']);
  });

  it('moves every clashing room on together, so none keeps the bare acronym', () => {
    expect(of('Wobbly Teapot Studio', 'Wobbly Teapot Store')).toEqual(['WTU', 'WTO']);
  });

  it('prefers three letters over a one-letter word’s two', () => {
    expect(of('Room B')).toEqual(['ROB']);
  });

  it('numbers rooms that clash past their last candidate', () => {
    expect(of('Ab', 'Ab')).toEqual(['AB1', 'AB2']);
  });
});
