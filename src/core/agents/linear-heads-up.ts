import { issueKey } from '../../shared/models';
import { LINEAR_HEADS_UP } from '../engines/claude/engine';

/** A Linear write the majordomo made without asking, as the person hears of it. */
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

/**
 * The heads-up for a call, if it's one of LINEAR_HEADS_UP that went through;
 * undefined for any other. Only the call's input says what it wrote: the
 * result is cut short (a tool_end's summary), so it isn't read for that.
 */
export function linearHeadsUp(tool: string, input: unknown, ok: boolean): HeadsUp | undefined {
  if (!ok || !LINEAR_HEADS_UP.includes(tool)) return undefined;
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

const LINEAR_URL = /https:\/\/linear\.app\/[^\s"'<>()[\]{}]+/;

/**
 * A link to what was written: the first Linear link in the result, when the
 * result wasn't cut before the link ended, else the issue's.
 */
export function headsUpLink(summary: string | undefined, issueUrl: string | undefined): string | undefined {
  const m = summary ? LINEAR_URL.exec(summary) : null;
  const whole = m && !(summary!.endsWith('…') && m.index + m[0].length >= summary!.length - 1);
  return whole ? m[0] : issueUrl;
}
