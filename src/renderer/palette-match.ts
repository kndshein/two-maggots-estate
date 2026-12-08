// The command palette's matching, apart from the palette so it can be tested without a window.

/** Every word typed appears somewhere in the label, in any order. */
export function matches(label: string, query: string): boolean {
  const l = label.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => l.includes(w));
}
