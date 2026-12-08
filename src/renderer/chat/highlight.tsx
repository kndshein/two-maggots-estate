// Syntax colours for code in tool cards and permission prompts. lowlight runs
// highlight.js and returns a tree that React renders, so no raw HTML is
// injected.

import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { common, createLowlight } from 'lowlight';
import type { ReactNode } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';

const lowlight = createLowlight(common);

/** Past this many lines, plain text: colouring a huge file line by line would stall the window. */
const MAX_LINES = 1500;

/** The highlight.js language for a file, from its extension, if it knows one. */
export function languageOf(path: string | undefined): string | undefined {
  const name = path?.split(/[\\/]/).pop();
  const ext = name?.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined;
  return ext && lowlight.registered(ext) ? ext : undefined;
}

/** One line of code, coloured. Lines are coloured one at a time, so a diff can mark each. */
export function highlightLine(line: string, language: string | undefined): ReactNode {
  if (!language) return line;
  return toJsxRuntime(lowlight.highlight(language, line), { Fragment, jsx, jsxs });
}

export function tooLong(texts: string[]): boolean {
  return texts.reduce((n, t) => n + t.split('\n').length, 0) > MAX_LINES;
}
