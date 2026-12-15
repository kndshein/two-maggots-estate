// The command palette's matching, apart from the palette so it can be tested without a window.

import { ISSUE_ID } from '../shared/linear';

/** Every word typed appears somewhere in the label, in any order. */
export function matches(label: string, query: string): boolean {
  const l = label.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => l.includes(w));
}

/**
 * What to ask Linear for, if anything: only an issue ID, or words no command
 * matches. A command's name (or the start of one) asks nothing, so it costs no
 * Linear call while the person types it.
 */
export function linearQuery(query: string, commandsMatched: number): string {
  const q = query.trim();
  return ISSUE_ID.test(q) || commandsMatched === 0 ? q : '';
}
