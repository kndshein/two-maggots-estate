/**
 * What a room's or agent's name is compared by: two names are the same name
 * if their keys match. One rule for refusing a taken name and for finding one
 * by name, so a name that's free is always one that can be found.
 * NFC: a typed "Café" and one from a macOS folder name (decomposed) are the same.
 */
export function nameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').normalize('NFC').toLowerCase();
}
