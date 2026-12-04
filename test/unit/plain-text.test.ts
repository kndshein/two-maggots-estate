import { describe, expect, it } from 'vitest';
import { plainText } from '../../src/core/notify/plain-text';

describe('plain text for notifications', () => {
  it('keeps the words and drops the Markdown', () => {
    expect(plainText('**Done.** See `a.ts` and [the docs](https://example.com).', 200)).toBe(
      'Done. See a.ts and the docs.',
    );
  });

  it('keeps words apart across blocks, list items and table cells', () => {
    expect(plainText('# Title\n\n- one\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |', 200)).toBe(
      'Title one two a b 1 2',
    );
    expect(plainText('```js\nconst x = 1;\n```\nafter', 200)).toBe('const x = 1; after');
  });

  it('drops raw HTML tags without leaving gaps', () => {
    expect(plainText('<b>bold</b> text', 200)).toBe('bold text');
    expect(plainText('a<br>b', 200)).toBe('ab');
  });

  it('keeps an image as its description, inline', () => {
    expect(plainText('word ![a cat](x.png) word', 200)).toBe('word a cat word');
    expect(plainText('word![img](x.png)word', 200)).toBe('wordimgword');
  });

  it('cuts long text, and copes with odd input', () => {
    expect(plainText('word '.repeat(100), 20)).toHaveLength(20);
    expect(plainText('word '.repeat(100), 20).endsWith('…')).toBe(true);
    for (const odd of ['', '[[[', '**_', '\u0000', '>'.repeat(1000)])
      expect(() => plainText(odd, 200)).not.toThrow();
  });
});
