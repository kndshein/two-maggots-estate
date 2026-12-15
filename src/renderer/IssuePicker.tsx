// Picking an issue to put time on (ME-205): the issues the app knows, grouped
// by their client's code, and "Look up in Linear…" for any other open one.
// The time-away prompt and the Time page's unplaced messages use it.

import { useEffect, useState, type ReactNode } from 'react';
import { projectCode, type IssueSearch, type LinearIssue } from '../shared/linear';
import type { PickIssue } from '../shared/models';
import { estate } from './estate';
import { ClientCode, dayWords } from './issue-time';

const NO_CODE = 'No client code';
/** Shorter isn't looked up: the channel refuses it, and it would match nearly everything. */
const LOOKUP_MIN = 2;
const LOOKUP_WAIT_MS = 300;

export interface PickItem extends PickIssue {
  /** Agents' time on it already covers what would count: listed, but it can't be picked. */
  covered?: boolean;
}

/** "logged today", "logged yesterday", "logged on Dec 3". */
export function loggedWords(at: number, now: number): string {
  return `logged${dayWords(at, now) || ' today'}`;
}

/** By client code, in the order given within each (covered ones last); those with no code at the end. */
function grouped(items: readonly PickItem[]): Array<[string, PickItem[]]> {
  const by = new Map<string, PickItem[]>();
  for (const i of items) {
    const g = projectCode(i.project) ?? NO_CODE;
    by.set(g, [...(by.get(g) ?? []), i]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a === NO_CODE ? 1 : b === NO_CODE ? -1 : a.localeCompare(b)))
    .map(([g, list]) => [g, [...list].sort((a, b) => Number(!!a.covered) - Number(!!b.covered))]);
}

/**
 * The list of issues to pick from, ending in "Look up in Linear…", which
 * swaps it for the lookup until an issue is picked or it's cancelled.
 * `before` are options of the caller's own, ahead of the issues; picking one
 * calls `onOther` with its value.
 */
export function IssuePicker({
  items,
  label,
  disabled,
  onPick,
  onFound,
  before,
  onOther,
}: {
  items: readonly PickItem[];
  label: string;
  disabled?: boolean;
  onPick: (issueId: string) => void;
  /** An issue the lookup found: main remembers the lookup, so it can be picked by its ID. */
  onFound: (issue: LinearIssue) => void;
  before?: ReactNode;
  onOther?: (value: string) => void;
}) {
  const [looking, setLooking] = useState(false);
  // As of when it was first shown: near enough for "logged yesterday".
  const [now] = useState(Date.now);
  if (looking)
    return (
      <LinearLookup
        onCancel={() => setLooking(false)}
        onFound={(i) => {
          setLooking(false);
          onFound(i);
        }}
      />
    );
  return (
    <select
      className="away-pick"
      aria-label={label}
      value=""
      disabled={disabled}
      onChange={(e) => {
        const v = e.target.value;
        if (v === 'linear') setLooking(true);
        else if (v.startsWith('issue:')) onPick(v.slice('issue:'.length));
        else if (v) onOther?.(v);
      }}
    >
      <option value="">{label}</option>
      {before}
      {grouped(items).map(([g, list]) => (
        <optgroup key={g} label={g}>
          {list.map((i) => (
            <option key={i.issue.id} value={`issue:${i.issue.id}`} disabled={i.covered}>
              {i.issue.id} {i.issue.title}
              {i.covered
                ? " (an agent's time already covers this)"
                : i.loggedAt !== null
                  ? ` (${loggedWords(i.loggedAt, now)})`
                  : ''}
            </option>
          ))}
        </optgroup>
      ))}
      <optgroup label="Linear">
        <option value="linear">Look up in Linear…</option>
      </optgroup>
    </select>
  );
}

/**
 * Linear's answer to a lookup, a moment after the person stops typing: null
 * until asked (under LOOKUP_MIN), 'busy' while asking.
 */
export function useIssueSearch(q: string): { result: IssueSearch | 'busy' | null; retry: () => void } {
  const [tries, setTries] = useState(0);
  const [answer, setAnswer] = useState<{ q: string; tries: number; result: IssueSearch } | null>(null);
  useEffect(() => {
    if (q.length < LOOKUP_MIN) return;
    let current = true;
    const t = setTimeout(() => {
      estate
        .invoke('linear.search', { query: q })
        .catch((err: unknown): IssueSearch => ({
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
        }))
        .then((result) => current && setAnswer({ q, tries, result }));
    }, LOOKUP_WAIT_MS);
    return () => {
      current = false;
      clearTimeout(t);
    };
  }, [q, tries]);
  const result =
    q.length < LOOKUP_MIN ? null : answer?.q === q && answer.tries === tries ? answer.result : 'busy';
  return { result, retry: () => setTries((n) => n + 1) };
}

/** Looks up an issue in Linear by its ID or words from its title. */
function LinearLookup({ onCancel, onFound }: { onCancel: () => void; onFound: (i: LinearIssue) => void }) {
  const [query, setQuery] = useState('');
  const q = query.trim();
  const { result, retry } = useIssueSearch(q);

  const note =
    q.length < LOOKUP_MIN
      ? 'Type 2 letters or an issue ID to look it up in Linear.'
      : result === 'busy' || result === null
        ? 'Looking in Linear…'
        : result.state === 'signed-out'
          ? 'Sign in to Linear in Settings to look up other issues.'
          : result.state === 'error'
            ? `Linear didn't answer: ${result.error}`
            : result.issues.length
              ? null
              : 'No open issue in Linear matches.';

  return (
    <div className="issue-lookup">
      <div className="issue-lookup-row">
        <input
          aria-label="Look up in Linear"
          placeholder="Issue ID or words from its title"
          maxLength={200}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && onCancel()}
        />
        <button className="btn small" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {result !== null &&
        result !== 'busy' &&
        result.state === 'ok' &&
        result.issues.map((i) => (
          <button key={i.id} className="issue-lookup-result" onClick={() => onFound(i)}>
            <ClientCode project={i.project} issueId={i.id} />
            <span className="issue-lookup-id">{i.id}</span> {i.title}
          </button>
        ))}
      {note && (
        <span className="muted">
          {note}
          {result !== null && result !== 'busy' && result.state === 'error' && (
            <>
              {' '}
              <button className="link" onClick={retry}>
                Try again
              </button>
            </>
          )}
        </span>
      )}
    </div>
  );
}
