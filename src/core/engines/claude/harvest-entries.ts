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

/**
 * The entry an update_time_entry call names. Harvest's API calls it
 * time_entry_id; `id` too, in case the connector names it so.
 */
export function updatedEntryId(input: unknown): string | undefined {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  for (const v of [i.time_entry_id, i.id])
    if ((typeof v === 'string' && v.trim()) || typeof v === 'number') return String(v).trim();
  return undefined;
}
