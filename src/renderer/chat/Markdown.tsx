// Chat text as Markdown (GitHub flavour: tables, task lists, strikethrough),
// where a single line break stays a line break, as typed.
//
// - HTML in a message is shown as text, never rendered.
// - https:// links open in the person's browser (main lets only those out);
//   any other link shows as plain text, since it couldn't open anyway.
// - Images aren't loaded: the app fetches nothing from the network, so an
//   image shows as its description.

import type { Parent, Root } from 'mdast';
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

const components: Components = {
  a: ({ href, children }) =>
    href?.startsWith('https://') ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="md-image">[image{alt ? `: ${alt}` : ''}]</span>,
};

/**
 * A block of HTML (say, a pasted <table>…</table>) would otherwise become bare
 * text with its line breaks lost: make it a paragraph of text instead, which
 * keeps its lines (via remark-breaks) and its spacing.
 */
const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem', 'footnoteDefinition']);

function htmlBlocksAsText() {
  const fix = (parent: Parent) => {
    // Only containers of blocks: inside a paragraph, heading, emphasis or table
    // cell, HTML is inline and already shows as text in its line.
    if (!BLOCK_CONTAINERS.has(parent.type)) return;
    parent.children = parent.children.map((node) =>
      node.type === 'html' ? { type: 'paragraph', children: [{ type: 'text', value: node.value }] } : node,
    ) as Parent['children'];
    for (const node of parent.children) if ('children' in node) fix(node);
  };
  return (tree: Root) => fix(tree);
}

const plugins = [remarkGfm, htmlBlocksAsText, remarkBreaks];

/** Memoised: a streaming reply re-renders the chat often, but old messages don't change. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
