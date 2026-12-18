import type { AgentEvent, EntryChange } from '../../shared/agent-events';
import { issueKey } from '../../shared/models';
import { HARVEST_UPDATE, HEADS_UP } from '../engines/claude/engine';
import { asRecord } from '../engines/claude/harvest-entries';

/** A Linear or Harvest write the majordomo made without asking, as the person hears of it. */
export interface HeadsUp {
  /** What was written and where, without the link. */
  what: string;
  /** The issue it was written on, when the call named one: its thread gets the heads-up. */
  issueId?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
/** An issue key (QQ-7), as threads have them. The tools take an issue's UUID too: no thread has that. */
const ISSUE_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const issueOf = (v: unknown): string | undefined => {
  const given = str(v);
  const id = given && issueKey(given);
  return id && ISSUE_KEY.test(id) ? id : undefined;
};

/** Where save_comment wrote, by the one parent it was given. */
const COMMENT_ON: ReadonlyArray<[key: string, label: string]> = [
  ['issueId', ''],
  ['projectId', 'project '],
  ['initiativeId', 'initiative '],
  ['documentId', 'document '],
  ['milestoneId', 'milestone '],
  ['statusUpdateId', 'status update '],
];

const hours = (h: number): string => `${Math.round(h * 100) / 100} h`;
/** The other fields an update set, as the person knows them. */
const FIELD: Record<string, string> = {
  notes: 'notes',
  project_id: 'project',
  task_id: 'task',
  started_time: 'start time',
  ended_time: 'end time',
};

/**
 * A Harvest entry update: the entry (its id, the first line of its notes,
 * which is the issue's title or a description, and its date), its hours
 * before and after, its date if that changed, and what else the call set.
 * What isn't known is said so, never shown as unchanged.
 */
function harvestUpdate({ id, before, after, others }: EntryChange): HeadsUp {
  const title = (after.notes ?? before?.notes)?.split('\n')[0]?.trim();
  const entry = [`Harvest entry${id ? ` ${id}` : ''}`, title && `“${title}”`].filter(Boolean).join(' ');
  const moved = before && after.date && after.date !== before.date;
  const on = before?.date ?? after.date;
  const change =
    before && after.hours !== undefined
      ? before.hours === after.hours
        ? `, still ${hours(after.hours)}`
        : ` from ${hours(before.hours)} to ${hours(after.hours)}`
      : after.hours !== undefined
        ? ` to ${hours(after.hours)} (its hours before aren’t known)`
        : before
          ? ` (it had ${hours(before.hours)}; its hours now aren’t known)`
          : ' (its hours aren’t known)';
  const set = others.map((f) => FIELD[f] ?? f);
  const also = set.length
    ? `, and set its ${[set.slice(0, -1).join(', '), set.at(-1)].filter(Boolean).join(' and ')}`
    : '';
  return {
    what: `updated ${entry}${on && !moved ? ` of ${on}` : ''}${change}${moved ? `, and moved it from ${before.date} to ${after.date}` : ''}${also}`,
  };
}

/**
 * The heads-up for a write that went through, if it's one of HEADS_UP;
 * undefined for any other. For Linear, only the call's input says what it
 * wrote: the result's shape isn't documented, so it isn't read.
 */
export function headsUpFor(e: Extract<AgentEvent, { kind: 'heads_up' }>): HeadsUp | undefined {
  const { tool, input } = e;
  if (!HEADS_UP.includes(tool)) return undefined;
  if (tool === HARVEST_UPDATE) return harvestUpdate(e.entry ?? { after: {}, others: [] });
  const i = asRecord(input);
  if (tool.endsWith('__save_comment')) {
    const on = COMMENT_ON.find(([key]) => str(i[key]));
    const issueId = on?.[0] === 'issueId' ? issueOf(i.issueId) : undefined;
    const where = !on
      ? ''
      : on[0] === 'issueId'
        ? ` on ${issueId ?? 'an issue'}`
        : ` on ${on[1]}${str(i[on[0]])}`;
    const did = str(i.id) ? 'updated a comment' : str(i.parentId) ? 'replied to a comment' : 'commented';
    return { what: `${did}${where} in Linear`, ...(issueId ? { issueId } : {}) };
  }
  const issueId = issueOf(i.issue);
  const name = str(i.title) ?? str(i.filename);
  return {
    what: `attached ${name ? `“${name}”` : 'a file'} to ${issueId ?? 'an issue'} in Linear`,
    ...(issueId ? { issueId } : {}),
  };
}
