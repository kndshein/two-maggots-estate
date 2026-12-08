import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { sendKey } from '../../src/renderer/chat/composer-keys';
import { Markdown } from '../../src/renderer/chat/Markdown';
import { COLLAPSE_AT, isLong, Report, summaryLine } from '../../src/renderer/chat/report';

const md = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe('message box keys', () => {
  it('sends on Enter, sends now on Ctrl+Enter, and leaves Shift+Enter for a new line', () => {
    expect(sendKey({ key: 'Enter', shiftKey: false, isComposing: false })).toBe('send');
    expect(sendKey({ key: 'Enter', shiftKey: false, ctrlKey: true, isComposing: false })).toBe('now');
    expect(sendKey({ key: 'Enter', shiftKey: true, isComposing: false })).toBeNull();
    expect(sendKey({ key: 'a', shiftKey: false, isComposing: false })).toBeNull();
  });

  it('lets Enter finish a character being composed (IME) instead of sending', () => {
    expect(sendKey({ key: 'Enter', shiftKey: false, isComposing: true })).toBeNull();
  });
});

describe('reports in chat', () => {
  it('collapses only long reports', () => {
    expect(isLong('Pip finished the task.')).toBe(false);
    expect(isLong('x'.repeat(COLLAPSE_AT - 1))).toBe(false);
    expect(isLong('x'.repeat(COLLAPSE_AT))).toBe(true);
  });

  it('sums a report up by its first line with text, without Markdown marks', () => {
    expect(summaryLine('\n\nThe plans are in for: **Add a footer**\n\n## Claude: Pip')).toBe(
      'The plans are in for: Add a footer',
    );
    expect(summaryLine('## Plan\n\nstuff')).toBe('Plan');
    expect(summaryLine('- `npm test` passes')).toBe('npm test passes');
    expect(summaryLine('keeps snake_case names')).toBe('keeps snake_case names');
    expect(summaryLine('')).toBe('');
    expect(summaryLine('```ts\nconst footer = true;\n```')).toBe('const footer = true;');
  });

  it('shows a short report in full and a long one collapsed to its sender and first line', () => {
    const short = renderToStaticMarkup(createElement(Report, { from: 'Pip', text: '**Done.**' }));
    expect(short).toContain('<div class="from">Pip</div>');
    expect(short).toContain('<strong>Done.</strong>');
    expect(short).not.toContain('<details');

    const text = `The plans are in for: **a footer**\n\n## Claude: Pip\n\n${'step '.repeat(COLLAPSE_AT)}`;
    const long = renderToStaticMarkup(createElement(Report, { from: 'Pip & Moss', text }));
    expect(long).toContain('<details class="msg msg-report">');
    expect(long).toContain('<span class="from">Pip &amp; Moss</span>');
    expect(long).toContain('The plans are in for: a footer');
    // The Markdown waits until it's opened.
    expect(long).not.toContain('<h2>');
  });

  it('cuts a long first line short', () => {
    const line = summaryLine('word '.repeat(100), 20);
    expect(line.length).toBeLessThanOrEqual(21);
    expect(line.endsWith('…')).toBe(true);
  });
});

describe('Markdown in chat', () => {
  it('renders emphasis, code, lists and GitHub tables', () => {
    const html = md('**bold** and `code`\n\n- one\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<table>');
    expect(html).toContain('<del>gone</del>');
  });

  it('shows HTML in a message as text, never as markup', () => {
    const html = md('hi <script>alert(1)</script> <img src=x onerror=alert(1)> <b>bold</b>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(md('use the <Button> component')).toContain('use the &lt;Button&gt; component');
  });

  it('shows a pasted HTML block as its own paragraph, lines kept', () => {
    const html = md('intro\n\n<table>\n  <tr><td>1</td></tr>\n</table>\n\nnext');
    expect(html).toContain('<p>&lt;table&gt;<br/>');
    expect(html).toContain('<p>next</p>');
    expect(html).not.toContain('<table>');
    // The same inside a quote.
    expect(md('> <div>\n> a\n> </div>')).toContain('<blockquote>\n<p>&lt;div&gt;<br/>');
    // Inline HTML stays inline: no paragraph inside a heading or bold text.
    expect(md('# Use <kbd>Enter</kbd>')).toBe(
      '<div class="md"><h1>Use &lt;kbd&gt;Enter&lt;/kbd&gt;</h1></div>',
    );
    expect(md('**a <i>b</i>**')).not.toContain('<p><p>');
  });

  it('keeps a single line break as typed', () => {
    expect(md('first line\nsecond line')).toContain('first line<br/>');
  });

  it("shows images as their description and doesn't load them", () => {
    const html = md('![a cat](https://example.com/cat.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('[image: a cat]');
  });

  it('opens links outside the app and drops script links', () => {
    expect(md('[docs](https://example.com)')).toContain(
      '<a href="https://example.com" target="_blank" rel="noreferrer">docs</a>',
    );
    expect(md('[x](javascript:alert(1))')).not.toContain('javascript:');
    // Only https links can open; others are plain text rather than dead links.
    expect(md('[site](http://example.com)')).not.toContain('<a');
    expect(md('[site](http://example.com)')).toContain('site');
  });
});
