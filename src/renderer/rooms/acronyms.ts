// The short name a room goes by where its full name won't fit: the collapsed sidebar's
// tiles and the chat header.

import type { Room } from '../../shared/models';

/** Words of a room's name: split on spaces, dashes and the like, and before capitals in camelCase. */
const wordsOf = (name: string) =>
  name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);

/**
 * Always three capitals, best first. Three or more words give their first three
 * initials (Wobbly Teapot Studio WTS), two words the first's initial and the second's
 * first two letters (Moonbeam Pickles MPI), one word its first three (Snorkelby SNO).
 * On a clash the last letter steps along its word (WTT, then WTU…), then the middle
 * one does (WES…). Only a name with fewer than three letters in all gets fewer.
 */
function candidates(name: string): string[] {
  const [a = '?', b = '', c = ''] = wordsOf(name).map((x) => x.toLowerCase());
  const i = (s: string) => s.slice(0, 1);
  const out: string[] = [];
  if (c) {
    out.push(i(a) + i(b) + i(c));
    for (const ch of c.slice(1)) out.push(i(a) + i(b) + ch);
    for (const ch of b.slice(1)) out.push(i(a) + ch + i(c));
  } else if (b) {
    out.push(i(a) + b.slice(0, 2));
    for (const ch of b.slice(2)) out.push(i(a) + i(b) + ch);
    for (const ch of a.slice(1)) out.push(i(a) + ch + i(b));
  } else {
    out.push(a.slice(0, 3));
    for (const ch of a.slice(3)) out.push(a.slice(0, 2) + ch);
  }
  const all = [...new Set(out.map((s) => s.toUpperCase()))];
  // A one-letter word ("Room B") makes the first pick two letters: three come first.
  return [...all.filter((s) => s.length === 3), ...all.filter((s) => s.length < 3)];
}

/**
 * Each room's acronym. Rooms whose acronyms clash all move to their next candidate
 * together (so neither keeps the bare one and looks like the only match), skipping any
 * a room that isn't moving already holds. Rooms still clashing past their last
 * candidate get a number no other room has, in place of their last letters.
 */
export function acronyms(rooms: Pick<Room, 'id' | 'name'>[]): Map<string, string> {
  const lists = new Map(rooms.map((r) => [r.id, candidates(r.name)]));
  const level = new Map(rooms.map((r) => [r.id, 0]));
  const listOf = (id: string) => lists.get(id) ?? ['?'];
  const pick = (id: string) => listOf(id)[level.get(id) ?? 0] ?? '?';
  const groups = () => {
    const by = new Map<string, string[]>();
    for (const r of rooms) by.set(pick(r.id), [...(by.get(pick(r.id)) ?? []), r.id]);
    return [...by.values()].filter((ids) => ids.length > 1);
  };
  for (;;) {
    const movable = groups()
      .flat()
      .filter((id) => (level.get(id) ?? 0) < listOf(id).length - 1);
    if (!movable.length) break;
    const held = new Set(rooms.filter((r) => !movable.includes(r.id)).map((r) => pick(r.id)));
    for (const id of movable) {
      const list = listOf(id);
      let l = (level.get(id) ?? 0) + 1;
      while (l < list.length - 1 && held.has(list[l] ?? '')) l++;
      level.set(id, l);
    }
  }
  const out = new Map(rooms.map((r) => [r.id, pick(r.id)]));
  const taken = new Set(out.values());
  // As many letters give way as the number has digits, to stay three long.
  const numbered = (id: string, n: number) => pick(id).slice(0, Math.max(1, 3 - String(n).length)) + n;
  for (const ids of groups())
    for (const id of ids) {
      let n = 1;
      while (taken.has(numbered(id, n))) n++;
      out.set(id, numbered(id, n));
      taken.add(numbered(id, n));
    }
  return out;
}
