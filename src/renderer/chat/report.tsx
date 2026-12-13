// Messages from someone other than the person (an agent's report, the
// majordomo's task, the app's note): long ones are collapsed to one line, since
// a report of plans runs to thousands of characters.

import { useState } from 'react';
import { Markdown } from './Markdown';

/** From this many characters on, a report starts collapsed. */
export const COLLAPSE_AT = 600;

export function isLong(text: string): boolean {
  return text.length >= COLLAPSE_AT;
}

/** Its first line with text, without Markdown's heading, list and emphasis marks, for a one-line preview. */
export function summaryLine(text: string, max = 200): string {
  const line =
    text
      .split(/\r?\n/)
      // A code fence's opening line (```ts) says nothing about the message.
      .filter((l) => !/^\s*(```|~~~)/.test(l))
      .map((l) =>
        l
          .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
          // Not underscores: they're in names like snake_case far more often than emphasis.
          .replace(/[*`]+/g, '')
          .trim(),
      )
      .find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

/**
 * `nameClass`: the ME-93 lab's colour for who it's from. `from` left out: the ME-93 lab's
 * round six names the sender beside the report's tab instead (r6-name-tab).
 */
export function Report({ from, text, nameClass }: { from?: string; text: string; nameClass?: string }) {
  const [open, setOpen] = useState(false);
  const fromClass = nameClass ? `from ${nameClass}` : 'from';
  if (!isLong(text)) {
    return (
      <div className="msg msg-report">
        {from !== undefined && <div className={fromClass}>{from}</div>}
        <Markdown text={text} />
      </div>
    );
  }
  return (
    <details className="msg msg-report" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {from !== undefined && <span className={fromClass}>{from}</span>}
        {!open && <span className="report-summary">{summaryLine(text)}</span>}
        {/* With no name the opened summary row would hold only its arrow. */}
        {open && from === undefined && <span className="report-summary">Hide</span>}
      </summary>
      {/* Rendered only when opened: a report of plans can be thousands of characters of Markdown. */}
      {open && <Markdown text={text} />}
    </details>
  );
}
