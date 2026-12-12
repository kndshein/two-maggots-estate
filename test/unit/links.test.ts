import { describe, expect, it } from 'vitest';
import { externalLink } from '../../src/shared/links';

describe('links that open outside the app', () => {
  it('lets http and https out, as the browser should get them', () => {
    expect(externalLink('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(externalLink('http://localhost:4321/x')).toBe('http://localhost:4321/x');
    expect(externalLink('http://[::1]:4321/x')).toBe('http://[::1]:4321/x');
    expect(externalLink('HTTPS://Example.COM/Path')).toBe('https://example.com/Path');
    expect(externalLink('http://example.com/a b')).toBe('http://example.com/a%20b');
  });

  it('keeps every other scheme, and what isn’t a URL, in', () => {
    for (const href of [
      undefined,
      '',
      'not a url',
      '/relative/path',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'file:///C:/Windows/win.ini',
      'mailto:a@example.com',
      'ftp://example.com/a',
      'vscode://file/C:/a',
      'data:text/html,<script>alert(1)</script>',
      'http://%5B::1%5D:4321/x',
      'https://',
    ]) {
      expect(externalLink(href), String(href)).toBeNull();
    }
  });
});
