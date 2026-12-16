// Markdown to plain text, for notifications (Windows shows no formatting):
// keeps the words, drops the symbols. Uses the same parser as the chat.

import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const parser = unified().use(remarkParse).use(remarkGfm);

/** A Markdown message's syntax tree, as the chat reads it. */
export function markdownTree(markdown: string): Root {
  return parser.parse(markdown) as Root;
}

/** Nodes that sit inside a line; anything else ends with a space so words don't run together. */
const INLINE = new Set([
  'text',
  'emphasis',
  'strong',
  'delete',
  'link',
  'linkReference',
  'inlineCode',
  'image',
  'imageReference',
  'footnoteReference',
  'html',
  'break',
]);

function collect(node: Nodes, out: string[]): void {
  if (node.type === 'image' || node.type === 'imageReference') out.push(node.alt ?? '');
  else if (node.type === 'break' || node.type === 'thematicBreak') out.push(' ');
  // Raw HTML tags are markup, not words: leave them out.
  else if (node.type !== 'html' && 'value' in node && typeof node.value === 'string') out.push(node.value);
  if ('children' in node) for (const child of node.children) collect(child as Nodes, out);
  if (!INLINE.has(node.type)) out.push(' ');
}

/** The text of a Markdown message on one line, cut to `max` characters. */
export function plainText(markdown: string, max: number): string {
  const out: string[] = [];
  collect(markdownTree(markdown), out);
  const one = out.join('').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
