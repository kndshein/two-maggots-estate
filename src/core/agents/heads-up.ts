import type { AgentEvent, HarvestEntry } from '../../shared/agent-events';
import { issueKey } from '../../shared/models';
import { HEADS_UP } from '../engines/claude/engine';
import { updatedEntryId } from '../engines/claude/harvest-entries';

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

/**
 * A Harvest entry update: the entry (its id, the first line of its notes,
 * which is the issue's title or a description, and its date), its hours
 * before and after, and its date if that changed. After: as the update's
 * result gives it, else as the call set it, else unchanged from before.
 */
function harvestUpdate(e: Extract<AgentEvent, { kind: 'heads_up' }>): HeadsUp {
  const i = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>;
  const { before, after } = e;
  const id = after?.id ?? before?.id ?? updatedEntryId(e.input);
  const set = typeof i.hours === 'number' && Number.isFinite(i.hours) ? i.hours : undefined;
  const hoursAfter = after?.hours ?? set ?? before?.hours;
  const dateAfter = after?.date ?? str(i.spent_date) ?? before?.date;
  const known: HarvestEntry | undefined = before ?? after;
  const title = known?.notes?.split('\n')[0]?.trim();
  const entry = [`Harvest entry ${id ?? ''}`.trim(), title && `“${title}”`].filter(Boolean).join(' ');
  const on = before?.date ?? dateAfter;
  const moved =
    before && dateAfter && dateAfter !== before.date
      ? `, and moved it from ${before.date} to ${dateAfter}`
      : '';
  const change =
    hoursAfter === undefined
      ? ''
      : !before
        ? ` to ${hours(hoursAfter)} (its hours before aren’t known: it wasn’t read from Harvest in this session)`
        : before.hours === hoursAfter
          ? `, still ${hours(hoursAfter)}`
          : ` from ${hours(before.hours)} to ${hours(hoursAfter)}`;
  return { what: `updated ${entry}${on && !moved ? ` of ${on}` : ''}${change}${moved}` };
}

/**
 * The heads-up for a write that went through, if it's one of HEADS_UP;
 * undefined for any other. For Linear, only the call's input says what it
 * wrote: the result's shape isn't documented, so it isn't read.
 */
export function headsUpFor(e: Extract<AgentEvent, { kind: 'heads_up' }>): HeadsUp | undefined {
  const { tool, input } = e;
  if (!HEADS_UP.includes(tool)) return undefined;
  if (tool.endsWith('__update_time_entry')) return harvestUpdate(e);
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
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
