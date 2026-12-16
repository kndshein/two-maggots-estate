// Whether the majordomo's words ask the person something: a sentence of its
// own ending in "?". A cheap check, not a model's reading, so it errs both
// ways: a question without "?" ("Let me know which") goes unseen, and a
// rhetorical one counts. What it costs when wrong is one short extra turn
// (LeadService.stopCheck), which says to end if nothing was asked.

import type { Nodes } from 'mdast';
import { markdownTree } from '../notify/plain-text';

/** Words that aren't the majordomo's own sentences: code, links and their text, quotes, markup. */
const NOT_ITS_OWN = new Set<Nodes['type']>([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'definition',
  'html',
  'blockquote',
]);

/** Inline nodes, which run on in their line; any other ends one. */
const INLINE = new Set<Nodes['type']>(['text', 'emphasis', 'strong', 'delete', 'break']);

/** Words in quotation marks, within a line: someone else's. */
const QUOTED = /"[^"\n]*"|“[^”\n]*”/g;

/** A "?" that ends a word (maybe before closing marks), not one inside a path or a query string. */
const ASKS = /\?(?=[)\]'’*_]*(?:\s|$))/;

function collect(node: Nodes, out: string[]): void {
  if (NOT_ITS_OWN.has(node.type)) {
    // Kept apart from the words around it: "Run `x`?" still ends in a question.
    out.push(' ');
    return;
  }
  if (node.type === 'text') out.push(node.value);
  if ('children' in node) for (const child of node.children) collect(child as Nodes, out);
  if (!INLINE.has(node.type)) out.push('\n');
}

/** Whether the Markdown asks the person something, by a "?" ending a sentence of its own. */
export function asksPerson(markdown: string): boolean {
  const out: string[] = [];
  collect(markdownTree(markdown), out);
  return ASKS.test(out.join('').replace(QUOTED, ' '));
}
