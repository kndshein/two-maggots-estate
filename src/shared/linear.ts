// A room's Linear issues, as the app reads them itself (ME-101): signed in to
// Linear's hosted MCP server, read only. Nothing here is stored but the room's
// source and the sign-in: issues are fetched when a room's page wants them.

/** Where a room's issues come from: a Linear initiative (all its projects) or one project. */
export interface LinearSource {
  kind: 'initiative' | 'project';
  /** The id Linear's MCP tools take: a UUID for an initiative, like P-ME-23 for a project. */
  id: string;
}

/** A source to pick, with its name as Linear has it now. */
export interface LinearSourceOption extends LinearSource {
  name: string;
  /** A project's initiatives, to tell same-named quarters apart. */
  under?: string;
}

/** Linear's workflow state types. */
export type LinearStatusType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';

export interface LinearIssue {
  id: string;
  title: string;
  url: string;
  /** Linear's git branch name. */
  branch: string | null;
  project: string | null;
  /** The state's name, like "Todo". */
  status: string;
  statusType: LinearStatusType;
  /** 0 none, 1 urgent … 4 low. */
  priority: number;
  /** YYYY-MM-DD. */
  dueDate: string | null;
}

export type LinearSignIn =
  | { state: 'signed-out' }
  | { state: 'signing-in' }
  | { state: 'signed-in' }
  /** Signed in once, but Linear no longer takes it (revoked, say): sign in again. */
  | { state: 'expired'; error: string };

/** A room's open issues, as the room page shows them. */
export type RoomIssues =
  | { state: 'no-source' }
  | { state: 'signed-out' }
  | { state: 'error'; error: string }
  | { state: 'ok'; sourceName: string; issues: LinearIssue[]; fetchedAt: number };

/** Issues Linear found for the person's lookup (an issue's ID, or words from its title). */
export type IssueSearch =
  { state: 'signed-out' } | { state: 'error'; error: string } | { state: 'ok'; issues: LinearIssue[] };

/** What the person typed reads as an issue's ID ("FL-41"): it's looked up as that, whatever its status. */
export const ISSUE_ID = /^[a-z][a-z0-9]*-\d+$/i;

/** A pull request for an issue in flight: from its Linear attachments, or `gh` on its agent's branch. */
export interface PrLink {
  url: string;
  title: string;
  /** From gh: OPEN, MERGED or CLOSED. */
  state?: string;
}

/** The client's code in a Linear project's name: what comes before its first ":" ("MB: 2026-Q4" is MB). */
export function projectCode(project: string | null | undefined): string | null {
  const colon = project?.indexOf(':') ?? -1;
  return (colon > 0 && project!.slice(0, colon).trim()) || null;
}

/**
 * The client's code to show next to an issue's ID: its project's code, unless
 * that's the issue's own team prefix (an ME issue under "ME: 2026-Q4"), which
 * the ID already shows.
 */
export function clientCode(project: string | null | undefined, issueId: string): string | null {
  const code = projectCode(project);
  const team = issueId.split('-')[0] ?? '';
  return code && code.toLowerCase() !== team.toLowerCase() ? code : null;
}

const STATUS_RANK: Record<LinearStatusType, number> = {
  // Already started in Linear (not by the app): first, it's furthest along.
  started: 0,
  unstarted: 1,
  backlog: 2,
  triage: 3,
  completed: 9,
  canceled: 9,
};

export const isOpen = (i: LinearIssue): boolean =>
  i.statusType !== 'completed' && i.statusType !== 'canceled';

/** Priority 1 (urgent) to 4 (low), then none (0). */
const priorityRank = (p: number): number => (p >= 1 && p <= 4 ? p : 5);

/**
 * The order they'll be worked on (Papa's rule): Todo, then Backlog, then
 * Triage (anything started in Linear before all three); in each, by priority,
 * then due date (none last).
 */
export function upNextOrder(issues: LinearIssue[]): LinearIssue[] {
  return issues
    .filter(isOpen)
    .sort(
      (a, b) =>
        STATUS_RANK[a.statusType] - STATUS_RANK[b.statusType] ||
        priorityRank(a.priority) - priorityRank(b.priority) ||
        (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') ||
        a.id.localeCompare(b.id, undefined, { numeric: true }),
    );
}
