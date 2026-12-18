import type { HarvestEntry } from '../../../shared/agent-events';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Deep enough for a list's entries inside an MCP result's text, not a runaway walk. */
const MAX_DEPTH = 8;

/** The object as a time entry, if it has a time entry's id, hours and spent_date (as Harvest's API names them). */
function asEntry(o: Record<string, unknown>): HarvestEntry | undefined {
  const id = typeof o.id === 'number' || typeof o.id === 'string' ? String(o.id) : '';
  const { hours, spent_date: date, notes } = o;
  if (!id || typeof hours !== 'number' || !Number.isFinite(hours)) return undefined;
  if (typeof date !== 'string' || !DATE.test(date)) return undefined;
  return { id, hours, date, ...(typeof notes === 'string' && notes.trim() ? { notes: notes.trim() } : {}) };
}

/**
 * The time entries a Harvest tool's result shows, in order. The connector's
 * result shape isn't documented, so this reads any of them: an MCP result's
 * content blocks, JSON in their text, and entries at any depth (a list's
 * `time_entries`, or one entry on its own). Text that isn't JSON shows none.
 */
export function harvestEntries(result: unknown): HarvestEntry[] {
  const out: HarvestEntry[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (typeof v === 'string') {
      const t = v.trim();
      if (!t.startsWith('{') && !t.startsWith('[')) return;
      try {
        walk(JSON.parse(t), depth + 1);
      } catch {
        // Not JSON: nothing to read.
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const entry = asEntry(o);
    if (entry) {
      out.push(entry);
      return;
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(result, 0);
  return out;
}

/** A tool call's input as an object, or an empty one. */
export const asRecord = (v: unknown): Record<string, unknown> =>
  (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;

/** What an update_time_entry call set, as far as its input says. */
export interface EntryUpdate {
  id?: string;
  hours?: number;
  date?: string;
  /** The other fields it set (notes, project_id…), by name. */
  others: string[];
}

/** The id field: Harvest's API calls it time_entry_id; `id` too, in case the connector names it so. */
const ID_FIELDS = ['time_entry_id', 'id'];

/**
 * An update_time_entry call's input, by Harvest's API field names (the
 * connector's aren't documented). A field it gives under another name isn't
 * read, so it's never taken as unchanged: it shows among `others`.
 */
export function entryUpdate(input: unknown): EntryUpdate {
  const i = asRecord(input);
  const idField = ID_FIELDS.find(
    (k) => (typeof i[k] === 'string' && i[k].trim()) || typeof i[k] === 'number',
  );
  const h = typeof i.hours === 'string' && i.hours.trim() ? Number(i.hours) : i.hours;
  const hours = typeof h === 'number' && Number.isFinite(h) ? h : undefined;
  const date = typeof i.spent_date === 'string' && DATE.test(i.spent_date) ? i.spent_date : undefined;
  const read = new Set([
    ...ID_FIELDS,
    ...(hours !== undefined ? ['hours'] : []),
    ...(date ? ['spent_date'] : []),
  ]);
  return {
    ...(idField ? { id: String(i[idField]).trim() } : {}),
    ...(hours !== undefined ? { hours } : {}),
    ...(date ? { date } : {}),
    others: Object.keys(i).filter((k) => !read.has(k) && i[k] !== undefined),
  };
}
