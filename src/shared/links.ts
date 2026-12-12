// Which links may leave the app for the person's browser. The renderer shows
// only these as links (anything else as plain text, since it couldn't open);
// main opens only these, so no renderer code can hand the system anything else.
//
// Not mailto: agents' chats are full of commit trailers like
// `Co-Authored-By: … <noreply@…>`, which would become mail links.

const SCHEMES = new Set(['http:', 'https:']);

/** The link as the browser should get it (parsed and re-serialised), or null if it must not open. */
export function externalLink(href: string | undefined): string | null {
  if (!href || !URL.canParse(href)) return null;
  const url = new URL(href);
  return SCHEMES.has(url.protocol) ? url.href : null;
}
