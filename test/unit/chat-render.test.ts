import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { sendKey } from '../../src/renderer/chat/composer-keys';
import { Markdown } from '../../src/renderer/chat/Markdown';
import { DecisionThread } from '../../src/renderer/needs-you/DecisionThread';
import type { ChatMessage, MessageBody } from '../../src/shared/models';
import { COLLAPSE_AT, isLong, Report, summaryLine } from '../../src/renderer/chat/report';
import {
  firstDrawn,
  follow,
  FOLLOWING,
  newestShown,
  SHOWN_PAGE,
  type Follow,
  type FollowEvent,
} from '../../src/renderer/chat/transcript';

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

describe('a decision’s thread', () => {
  const thread = (...bodies: MessageBody[]) =>
    renderToStaticMarkup(
      createElement(DecisionThread, {
        messages: bodies.map((body, i): ChatMessage => ({
          id: `m${i}`,
          agentId: 'lead',
          role: body.type === 'user' ? 'user' : 'assistant',
          body,
          createdAt: i,
        })),
      }),
    );
  const asks: MessageBody = { type: 'assistant', text: 'Merge it?' };
  const says: MessageBody = { type: 'user', text: 'Not yet' };

  it('names who wrote each message, oldest first', () => {
    const html = thread({ type: 'user', text: 'The plans are in', from: 'Pip' }, asks, says);
    expect([...html.matchAll(/class="from[^"]*">([^<]+)</g)].map((m) => m[1])).toEqual([
      'Pip',
      'Majordomo',
      'You',
    ]);
    expect(html).not.toContain('earlier messages');
  });

  it('starts a long one with every message showing, and a way to hide the earlier ones', () => {
    const html = thread(asks, says, asks, says, asks);
    expect(html.match(/class="ny-line"/g)).toHaveLength(5);
    expect(html).toContain('Hide earlier messages');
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

  const link = (href: string, text = href) =>
    `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;

  it('opens http and https links outside the app, in all three forms', () => {
    expect(md('[docs](https://example.com)')).toContain(link('https://example.com/', 'docs'));
    expect(md('[app](http://localhost:4321/a)')).toContain(link('http://localhost:4321/a', 'app'));
    expect(md('see <http://localhost:4321/b> now')).toContain(link('http://localhost:4321/b'));
    expect(md('see http://example.com/c now')).toContain(link('http://example.com/c'));
    expect(md('see www.example.com now')).toContain(link('http://www.example.com/', 'www.example.com'));
    expect(md('see http://127.0.0.1:3000/x now')).toContain(link('http://127.0.0.1:3000/x'));
    expect(md('[upper](HTTPS://Example.com/Path)')).toContain(link('https://example.com/Path', 'upper'));
    expect(md('[v6](http://[::1]:4321/a)')).toContain(link('http://[::1]:4321/a', 'v6'));
    expect(md('see <http://[::1]:4321/b> now')).toContain(link('http://[::1]:4321/b'));
    expect(md('[v6](http://me@[::1]:4321/c)')).toContain(link('http://me@[::1]:4321/c', 'v6'));
    // What shows as the link is what opens, not the loose form the page would resolve against itself.
    expect(md('[loose](http:example.com/x)')).toContain(link('http://example.com/x', 'loose'));
  });

  it('links bare localhost URLs, [::1] included', () => {
    expect(md('open http://localhost:4321/x now')).toContain(link('http://localhost:4321/x'));
    expect(md('open https://localhost:4321/x now')).toContain(link('https://localhost:4321/x'));
    expect(md('open http://[::1]:4321/x now')).toContain(link('http://[::1]:4321/x'));
    expect(md('open HTTPS://[::1]/x now')).toContain(link('https://[::1]/x', 'HTTPS://[::1]/x'));
    expect(md('http://localhost')).toContain(link('http://localhost/', 'http://localhost'));
    expect(md('http://[::1]')).toContain(link('http://[::1]/', 'http://[::1]'));
    expect(md('at http://localhost:4321/a/b?q=1&r=2#top.')).toContain(
      link('http://localhost:4321/a/b?q=1&amp;r=2#top'),
    );
    expect(md('at http://[::1]:4321/a/b?q=1&r=2#top.')).toContain(
      link('http://[::1]:4321/a/b?q=1&amp;r=2#top'),
    );
  });

  it('leaves trailing punctuation and unbalanced brackets out of a bare localhost link', () => {
    for (const host of ['localhost', '[::1]']) {
      const url = `http://${host}:4321/x`;
      expect(md(`Open ${url}.`)).toContain(`${link(url)}.`);
      expect(md(`Open ${url}, then`)).toContain(`${link(url)}, then`);
      expect(md(`Is it ${url}?!`)).toContain(`${link(url)}?!`);
      expect(md(`(see ${url})`)).toContain(`(see ${link(url)})`);
      expect(md(`see ${url}/wiki/a_(b) ok`)).toContain(link(`${url}/wiki/a_(b)`));
      expect(md(`"${url}"`)).toContain(`&quot;${link(url)}&quot;`);
      expect(md(`see ${url}]`)).toContain(`${link(url)}]`);
      expect(md(`see ${url}&b;`)).toContain(`${link(url)}&amp;b;`);
      expect(md(`*${url}*`)).toContain(`<em>${link(url)}</em>`);
    }
  });

  it('leaves a trailing character reference out of a bare localhost link', () => {
    // Only localhost: [::1]'s plugin sees text after `&amp;` is already decoded to `&`.
    expect(md('see http://localhost:4321/x&amp;.')).toContain(`${link('http://localhost:4321/x')}&amp;.`);
  });

  it('links only real bare [::1] URLs', () => {
    for (const text of [
      'see http://[::1]x now',
      'see http://[::1]:x now',
      'see xhttp://[::1]/ now',
      'see http://[::2]/ now',
    ]) {
      expect(md(text), text).not.toContain('<a');
    }
  });

  it('shows a standalone autolink paragraph as a link, not as escaped HTML', () => {
    expect(md('<http://localhost:4321/x>')).toBe(
      `<div class="md"><p>${link('http://localhost:4321/x')}</p></div>`,
    );
  });

  it('keeps URLs in code as code', () => {
    expect(md('run `curl http://localhost:4321/x`')).toContain('<code>curl http://localhost:4321/x</code>');
    expect(md('run `curl http://[::1]:4321/x`')).toContain('<code>curl http://[::1]:4321/x</code>');
    expect(md('```\nhttp://localhost:4321/x\nhttp://[::1]:4321/x\nhttps://example.com\n```')).not.toContain(
      '<a',
    );
    // Already a link: not linked again inside its label.
    expect(md('[http://[::1]:4321/x](http://localhost:4321/y)')).toBe(
      `<div class="md"><p>${link('http://localhost:4321/y', 'http://[::1]:4321/x')}</p></div>`,
    );
  });

  it('shows links of other schemes as plain text rather than dead links', () => {
    for (const text of [
      '[x](javascript:alert(1))',
      '[x](file:///C:/Windows/win.ini)',
      '[x](ftp://example.com/a)',
      '[x](mailto:a@example.com)',
      'mail a@example.com',
      'Co-Authored-By: Claude <noreply@anthropic.com>',
      '[x](vscode://file/C:/a)',
    ]) {
      const html = md(text);
      expect(html, text).not.toContain('<a');
      expect(html, text).not.toContain('javascript:');
    }
    expect(md('[site](ftp://example.com)')).toContain('site');
  });
});

describe('the transcript’s newest messages', () => {
  it('draws the newest page of a long chat, and all of a short one', () => {
    expect(newestShown(SHOWN_PAGE - 1)).toBe(0);
    expect(newestShown(SHOWN_PAGE)).toBe(0);
    expect(newestShown(1500)).toBe(1500 - SHOWN_PAGE);
  });

  it('moves on in steps, drawing a page to a page and a half', () => {
    for (let total = SHOWN_PAGE + 1; total < 400; total++) {
      const drawn = total - newestShown(total);
      expect(drawn).toBeGreaterThanOrEqual(SHOWN_PAGE);
      expect(drawn).toBeLessThan(SHOWN_PAGE * 1.5);
    }
    expect(newestShown(SHOWN_PAGE + 1)).toBe(newestShown(SHOWN_PAGE + 49));
  });
});

describe('following the newest messages', () => {
  const after = (...events: FollowEvent[]): Follow => events.reduce(follow, FOLLOWING);

  // Where the newest all fit on screen, Show earlier never scrolls the chat up: following on with
  // earlier ones drawn, each new message was drawn on top of them, and none ever let go.
  it('stops following when earlier messages are asked for, though nothing scrolled', () => {
    expect(after({ type: 'earlier', id: 'm50' })).toEqual({ following: false, from: 'm50' });
  });

  it('draws the newest whenever it follows, after any way there', () => {
    const ways: FollowEvent[][] = [
      [{ type: 'bottom' }],
      [{ type: 'earlier', id: 'm50' }, { type: 'bottom' }],
      [{ type: 'up', first: 'm100' }, { type: 'earlier', id: 'm0' }, { type: 'bottom' }],
      [{ type: 'earlier', id: 'm50' }, { type: 'bottom' }, { type: 'bottom' }],
    ];
    for (const events of ways) expect(after(...events)).toEqual(FOLLOWING);
    expect(after({ type: 'bottom' }, { type: 'earlier', id: 'm50' })).toEqual({
      following: false,
      from: 'm50',
    });
  });

  it('keeps the first drawn while scrolled up, and lets it go at the bottom', () => {
    expect(after({ type: 'up', first: 'm100' })).toEqual({ following: false, from: 'm100' });
    expect(after({ type: 'up', first: 'm100' }, { type: 'up', first: 'm150' }).from).toBe('m100');
    expect(after({ type: 'up', first: 'm100' }, { type: 'bottom' })).toEqual(FOLLOWING);
  });

  // The jump waits on the history (its load can fail and never come) and on the chat showing: drawn
  // from the picked message meanwhile, every new one would add a row and none be let go.
  it('draws from a picked message only once it can jump to it', () => {
    const drawn = (total: number, canJump: boolean) => total - firstDrawn(newestShown(total), 0, canJump);
    expect(drawn(200, true)).toBe(200);
    for (const total of [200, 2_000, 20_000]) expect(drawn(total, false)).toBeLessThan(SHOWN_PAGE * 1.5);
    expect(firstDrawn(newestShown(200), 180, true)).toBe(newestShown(200));
  });
});
