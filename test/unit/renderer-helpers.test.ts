import { describe, expect, it } from 'vitest';
import { languageOf } from '../../src/renderer/chat/highlight';
import { matches } from '../../src/renderer/CommandPalette';

describe('command palette matching', () => {
  it('matches every typed word anywhere, in any order, ignoring case', () => {
    expect(matches('Add an agent to Garden', 'garden add')).toBe(true);
    expect(matches('Pip Garden', 'pi')).toBe(true);
    expect(matches('Pip Garden', 'moss')).toBe(false);
    expect(matches('Anything', '  ')).toBe(true);
  });
});

describe('syntax colours', () => {
  it("picks the language from a file's extension, on Windows paths too", () => {
    expect(languageOf('C:\\repo\\src\\app.ts')).toBe('ts');
    expect(languageOf('/repo/styles.css')).toBe('css');
    expect(languageOf('/repo/Makefile')).toBeUndefined();
    expect(languageOf('/repo/notes.unknownext')).toBeUndefined();
    expect(languageOf(undefined)).toBeUndefined();
  });
});
