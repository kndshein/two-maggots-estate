// Chat text as Markdown (GitHub flavour: tables, task lists, strikethrough),
// where a single line break stays a line break, as typed.
//
// - HTML in a message is shown as text, never rendered.
// - http(s) links open in the person's browser (see shared/links: main lets
//   only those out); any other link shows as plain text, since it couldn't open.
// - Images aren't loaded: the app fetches nothing from the network, so an
//   image shows as its description.

import type { Parent, PhrasingContent, Root } from 'mdast';
import { findAndReplace } from 'mdast-util-find-and-replace';
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { externalLink } from '../../shared/links';

/** Markdown percent-encodes an IPv6 host's brackets (%5B::1%5D), which makes the URL invalid: put them back. */
const ENCODED_IPV6_HOST = /^(https?:\/\/(?:[^/?#@]*@)?)%5B([0-9a-f:.]+)%5D/i;

const components: Components = {
  a: ({ href, children }) => {
    // The link as main will open it: the page would resolve a loose one (http:a.com) against its own URL instead.
    const url = externalLink(href?.replace(ENCODED_IPV6_HOST, '$1[$2]'));
    return url ? (
      <a href={url} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    );
  },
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

/**
 * GitHub Markdown links a bare http://localhost:4321/ but not http://[::1]:4321/
 * (a literal URL's host can't start with a bracket), which is where a dev
 * server can be: link those the same way. GitHub's rules for where the URL
 * ends: at whitespace or `<`, then without trailing punctuation or an unmatched
 * `)`. Only text: never inside a link or code. One difference: this sees text
 * with character references already decoded, so a written `&amp;` right after
 * the URL stays in it as `&`.
 */
const BARE_IPV6_LOOPBACK = /(?<![a-z])https?:\/\/\[::1\][^\s<]*/gi;
const TRAILING = new Set('!"\'*,.:;?_~]');

function linkBareIpv6Loopback() {
  return (tree: Root) =>
    findAndReplace(
      tree,
      [
        BARE_IPV6_LOOPBACK,
        (value: string) => {
          const hostEnd = value.indexOf(']') + 1;
          let url = value;
          while (url.length > hostEnd) {
            // `&name;` at the end trails as a whole.
            const entity = /&[a-z]+;$/i.exec(url);
            if (entity && entity.index >= hostEnd) {
              url = url.slice(0, entity.index);
              continue;
            }
            const last = url.at(-1)!;
            const unmatched = last === ')' && url.split(')').length > url.split('(').length;
            if (!TRAILING.has(last) && !unmatched) break;
            url = url.slice(0, -1);
          }
          // After the host only a port, then a path, query or hash: http://[::1]x isn't a URL.
          if (!/^(:\d+)?([/?#]|$)/.test(url.slice(hostEnd))) return false;
          const nodes: PhrasingContent[] = [{ type: 'link', url, children: [{ type: 'text', value: url }] }];
          if (url !== value) nodes.push({ type: 'text', value: value.slice(url.length) });
          return nodes;
        },
      ],
      { ignore: ['link', 'linkReference', 'code', 'inlineCode'] },
    );
}

const plugins = [remarkGfm, linkBareIpv6Loopback, htmlBlocksAsText, remarkBreaks];

/** Memoised: the chat re-renders on each new message, status or prompt, but old messages don't change. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
