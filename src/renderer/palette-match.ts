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
 * matches (as `matches` does: all found in one command's label and hint). So
 * typing a command's name costs no Linear call, though a word that's in some
 * command (like "add") doesn't search Linear either.
 * `commandsMatched` is null while the commands aren't all known yet (the
 * issues' are loading): words one of those will match would look unmatched.
 */
export function linearQuery(query: string, commandsMatched: number | null): string {
  const q = query.trim();
  if (commandsMatched === null) return '';
  return ISSUE_ID.test(q) || commandsMatched === 0 ? q : '';
}
