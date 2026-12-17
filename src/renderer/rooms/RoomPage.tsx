// A room's page (ME-101): its threads (ME-224), those waiting on the person
// first as Needs-you shows them, its issues in flight and queued, and its
// Linear issues up next. Linear is read by the app itself
// (signed in once); without it, the page shows in flight and queued only.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  upNextOrder,
  type LinearIssue,
  type LinearSourceOption,
  type PrLink,
  type RoomIssues,
} from '../../shared/linear';
import { inFlightKey, type InFlightIssue, type QueuedWork, type Room } from '../../shared/models';
import { papaAsks, roomThreads, waitsOnPapa, type ThreadSummary } from '../../shared/threads';
import { summaryLine } from '../chat/report';
import { estate } from '../estate';
import { NeedsYouRows, ThreadTitle } from '../needs-you/NeedsYouView';
import { useAgents } from '../store/agents';
import { attempt, useAppState } from '../store/app';
import { useRooms } from '../store/rooms';
import { useThreads } from '../store/threads';
import { useView } from '../store/view';
import { LatestFromMajordomo } from './RoomMessage';
import { planThread } from './RoomWork';
import { useLinearNames } from '../store/linear-names';

const PRIORITY = ['', 'Urgent', 'High', 'Medium', 'Low'];

/** Runs a button's action once at a time, with its error in the toast. */
function useBusy(): [boolean, (fn: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await attempt(fn);
    setBusy(false);
  }, []);
  return [busy, run];
}

function IssueTitle({ id, title, url }: { id: string; title: string; url: string }) {
  return (
    <span className="rp-title">
      <a href={url} target="_blank" rel="noreferrer">
        {id}
      </a>{' '}
      {title}
    </span>
  );
}

/** Project · status · priority · due date, as Linear has them, once the room's issues are loaded. */
function Meta({ issue }: { issue: LinearIssue | undefined }) {
  if (!issue) return null;
  const parts = [
    issue.project,
    issue.status,
    PRIORITY[issue.priority],
    issue.dueDate && `due ${issue.dueDate}`,
  ];
  return <span className="rp-meta">{parts.filter(Boolean).join(' · ')}</span>;
}

function LinearSource({ room, issues }: { room: Room; issues: RoomIssues | null }) {
  const linear = useAppState((s) => s.linear);
  const [options, setOptions] = useState<LinearSourceOption[] | null>(null);
  const [busy, run] = useBusy();

  if (!linear || linear.state === 'signed-out' || linear.state === 'expired') {
    return (
      <div className="rp-source">
        <button
          className="btn small"
          disabled={busy}
          onClick={() => void run(() => estate.invoke('linear.signIn', {}))}
        >
          Sign in with Linear
        </button>
        <span className="muted">
          {linear?.state === 'expired' ? linear.error : 'To see this room’s issues up next. Read only.'}
        </span>
      </div>
    );
  }
  if (linear.state === 'signing-in') {
    return (
      <div className="rp-source">
        <span className="muted">Finish signing in to Linear in your browser…</span>
      </div>
    );
  }
  if (options) {
    const value = room.linear ? `${room.linear.kind}:${room.linear.id}` : '';
    const choose = (v: string) =>
      run(async () => {
        const o = options.find((x) => `${x.kind}:${x.id}` === v);
        await estate.invoke('rooms.update', { id: room.id, linear: o ? { kind: o.kind, id: o.id } : null });
        setOptions(null);
      });
    return (
      <div className="rp-source">
        <label>
          Issues from{' '}
          <select value={value} disabled={busy} onChange={(e) => void choose(e.target.value)}>
            <option value="">None</option>
            {(['initiative', 'project'] as const).map((kind) => (
              <optgroup
                key={kind}
                label={kind === 'initiative' ? 'Initiatives (all their projects)' : 'Projects'}
              >
                {options
                  .filter((o) => o.kind === kind)
                  .map((o) => (
                    <option key={o.id} value={`${o.kind}:${o.id}`}>
                      {o.name}
                      {o.under ? ` (${o.under})` : ''}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        <button className="link" onClick={() => setOptions(null)}>
          Cancel
        </button>
      </div>
    );
  }
  const pick = () =>
    run(async () => {
      const list = await estate.invoke('linear.sources', {});
      useLinearNames.getState().set(list);
      setOptions(list);
    });
  return (
    <div className="rp-source">
      {room.linear ? (
        <span>
          Issues from <strong>{issues?.state === 'ok' ? issues.sourceName : room.linear.id}</strong>{' '}
          <span className="muted">({room.linear.kind})</span>
        </span>
      ) : (
        <span className="muted">No Linear initiative or project for this room yet.</span>
      )}
      <button className="link" disabled={busy} onClick={() => void pick()}>
        {room.linear ? 'Change' : 'Choose'}
      </button>
      <button
        className="link rp-sign-out"
        data-intent="danger"
        disabled={busy}
        onClick={() => void run(() => estate.invoke('linear.signOut', {}))}
      >
        Sign out of Linear
      </button>
    </div>
  );
}

/**
 * A plan with no issue, by its thread's short title (ME-201), which opens the
 * thread. With no thread to go by, its task's first line: the whole task can
 * run to paragraphs.
 */
function PlanTitle({ of, task }: { of: { readonly threadId: string | null }; task: string }) {
  const thread = useThreads((s) => planThread(of, s.threads));
  const showThread = useView((s) => s.showThread);
  return (
    <span className="rp-title">
      Plan with no issue:{' '}
      {thread ? (
        <button className="link" onClick={() => showThread(thread.id)}>
          {thread.title}
        </button>
      ) : (
        <span title={task}>“{summaryLine(task, 120)}”</span>
      )}
    </span>
  );
}

function InFlightRow({ f, issue, prs }: { f: InFlightIssue; issue?: LinearIssue; prs: PrLink[] }) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === f.workerAgentId));
  const select = useAgents((s) => s.select);
  const [busy, run] = useBusy();
  const release = () =>
    run(() =>
      estate.invoke('issues.release', f.issue ? { issueId: f.issue.id } : { delegationId: f.delegationId }),
    );
  return (
    <li className="rp-row">
      <div className="rp-main">
        {f.issue ? <IssueTitle {...f.issue} /> : <PlanTitle of={f} task={f.task} />}
        <span className="rp-meta">
          {agent ? (
            <button className="link" onClick={() => select(agent.id)}>
              {agent.name}
            </button>
          ) : (
            'An archived agent'
          )}{' '}
          {f.worked ? 'working on it' : 'planning'}
        </span>
        <Meta issue={issue} />
        {prs.length > 0 && (
          <span className="rp-prs">
            {prs.map((p) => (
              <a key={p.url} href={p.url} target="_blank" rel="noreferrer" title={p.title}>
                PR #{p.url.split('/').pop()}
                {p.state && p.state !== 'OPEN' ? ` (${p.state.toLowerCase()})` : ''}
              </a>
            ))}
          </span>
        )}
      </div>
      <div className="rp-actions">
        {f.issue && (
          <button
            className="btn small primary"
            disabled={busy}
            title="Closes its time and hands the majordomo what to log to Harvest"
            onClick={() =>
              void run(() => estate.invoke('time.done', { issueId: (f.issue as { id: string }).id }))
            }
          >
            Done
          </button>
        )}
        <button
          className="btn small"
          data-intent="danger"
          disabled={busy}
          title="It was abandoned: it stops counting toward this room's limit"
          onClick={() => void release()}
        >
          Stop counting
        </button>
      </div>
    </li>
  );
}

function QueuedRow({
  q,
  full,
  last,
  issue,
}: {
  q: QueuedWork;
  full: boolean;
  last: boolean;
  issue?: LinearIssue;
}) {
  const agentId = q.args.tool === 'plan' ? undefined : q.args.agent;
  const phase = q.args.tool === 'plan' ? 'plan' : (q.args.phase ?? 'work');
  const agent = useAgents((s) => (agentId ? s.agents.find((a) => a.id === agentId) : undefined));
  const [busy, run] = useBusy();
  const start = () => {
    if (full && !window.confirm('This room is at its limit. Start it anyway, over the limit?')) return;
    void run(() => estate.invoke('queue.start', { id: q.id, anyway: full }));
  };
  return (
    <li className="rp-row">
      <div className="rp-main">
        {q.args.issue ? <IssueTitle {...q.args.issue} /> : <PlanTitle of={q} task={q.args.task} />}
        <span className="rp-meta">
          {phase === 'plan' ? 'To plan' : phase === 'ask' ? 'A question' : 'To work on'}
          {agent ? `, by ${agent.name}` : ''} · queued{' '}
          {new Date(q.queuedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
        </span>
        <Meta issue={issue} />
      </div>
      <div className="rp-actions">
        <button className="btn small primary" disabled={busy} onClick={start}>
          {full ? 'Start anyway' : 'Start'}
        </button>
        <button
          className="btn small"
          disabled={busy || q.position === 1}
          aria-label="Move up"
          title="Move up"
          onClick={() => void run(() => estate.invoke('queue.move', { id: q.id, by: -1 }))}
        >
          ↑
        </button>
        <button
          className="btn small"
          disabled={busy || last}
          aria-label="Move down"
          title="Move down"
          onClick={() => void run(() => estate.invoke('queue.move', { id: q.id, by: 1 }))}
        >
          ↓
        </button>
        <button
          className="btn small"
          data-intent="danger"
          disabled={busy}
          onClick={() => void run(() => estate.invoke('queue.drop', { id: q.id }))}
        >
          Drop
        </button>
      </div>
    </li>
  );
}

/** A thread of the room's that waits on nobody: its title and latest word, to open it. */
function ThreadLine({ summary }: { summary: ThreadSummary }) {
  const showThread = useView((s) => s.showThread);
  const waitsOnMajordomo = summary.asks.length > 0;
  return (
    <li className="rp-row">
      <div className="rp-main">
        <ThreadTitle summary={summary} />
        {summary.latest && <span className="rp-meta">{summaryLine(summary.latest.text, 160)}</span>}
        <span className="rp-meta">
          {waitsOnMajordomo ? 'An agent waits on the majordomo · ' : ''}
          {new Date(summary.lastAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
        </span>
      </div>
      <div className="rp-actions">
        <button className="btn small" onClick={() => showThread(summary.thread.id)}>
          Open thread
        </button>
      </div>
    </li>
  );
}

function UpNextRow({ room, issue }: { room: Room; issue: LinearIssue }) {
  const [busy, run] = useBusy();
  const [asked, setAsked] = useState(false);
  const plan = () =>
    run(async () => {
      await estate.invoke('rooms.planIssue', { roomId: room.id, issueId: issue.id, title: issue.title });
      setAsked(true);
    });
  return (
    <li className="rp-row">
      <div className="rp-main">
        <IssueTitle {...issue} />
        <Meta issue={issue} />
      </div>
      <div className="rp-actions">
        <button
          className="btn small primary"
          disabled={busy || asked}
          title={`Asks the majordomo to plan ${issue.id} in ${room.name}`}
          onClick={() => void plan()}
        >
          {asked ? 'Asked' : 'Start'}
        </button>
        <a className="btn small" href={issue.url} target="_blank" rel="noreferrer">
          Open in Linear
        </a>
      </div>
    </li>
  );
}

function UpNext({ room, issues, taken }: { room: Room; issues: RoomIssues | null; taken: Set<string> }) {
  const linear = useAppState((s) => s.linear);
  if (linear?.state !== 'signed-in')
    return <p className="muted">Sign in with Linear (above) to see what’s next here.</p>;
  if (!issues) return <p className="muted">Loading…</p>;
  if (issues.state === 'no-source')
    return (
      <p className="muted">Choose this room’s Linear initiative or project (above) to see what’s next.</p>
    );
  if (issues.state === 'signed-out')
    return <p className="muted">Sign in with Linear (above) to see what’s next here.</p>;
  if (issues.state === 'error')
    return <p className="muted rp-error">Couldn’t load the issues: {issues.error}</p>;
  const next = upNextOrder(issues.issues).filter((i) => !taken.has(i.id));
  if (!next.length) return <p className="muted">Nothing open in {issues.sourceName} besides what’s above.</p>;
  return (
    <ul className="rp-list">
      {next.map((i) => (
        <UpNextRow key={i.id} room={room} issue={i} />
      ))}
    </ul>
  );
}

export function RoomPage({ roomId }: { roomId: string }) {
  const room = useRooms((s) => s.rooms.find((r) => r.id === roomId));
  const load = useRooms((s) => s.load[roomId]);
  const linearState = useAppState((s) => s.linear?.state);
  // Needs-you's rows, filed under the room their thread is about (ME-182).
  const waiting = useThreads(
    useShallow((s) => s.waiting.filter((r) => r.kind === 'thread' && r.summary.thread.roomId === roomId)),
  );
  const allThreads = useThreads((s) => s.threads);
  const others = useMemo(
    () => roomThreads(roomId, allThreads).filter((t) => !waitsOnPapa(t)),
    [roomId, allThreads],
  );
  // The latest message asks something here: its row below shows it already.
  const latestId = useRooms((s) => s.messages?.[roomId]?.messageId);
  const latestWaits = waiting.some(
    (r) => r.kind === 'thread' && papaAsks(r.summary).some((a) => a.messageId === latestId),
  );
  // What was fetched, and for which source and sign-in: a change shows Loading until the next comes.
  const [fetched, setFetched] = useState<{ key: string; issues: RoomIssues } | null>(null);
  const [prs, setPrs] = useState<Record<string, PrLink[]>>({});
  const [refreshing, setRefreshing] = useState(false);
  const key = `${room?.linear ? `${room.linear.kind}:${room.linear.id}` : ''}|${linearState ?? ''}`;
  const issues = fetched?.key === key ? fetched.issues : null;

  const fetchIssues = useCallback(
    (refresh: boolean) => attempt(() => estate.invoke('linear.roomIssues', { roomId, refresh })),
    [roomId],
  );
  useEffect(() => {
    let current = true;
    void fetchIssues(false).then((got) => got && current && setFetched({ key, issues: got }));
    return () => {
      current = false;
    };
  }, [fetchIssues, key]);
  const refresh = async () => {
    const asked = key;
    setRefreshing(true);
    const got = await fetchIssues(true);
    setRefreshing(false);
    // The source or sign-in may have changed meanwhile: then what came for it wins.
    if (got) setFetched((prev) => (prev && prev.key !== asked ? prev : { key: asked, issues: got }));
  };

  const inFlightIds = (load?.inFlight ?? []).flatMap((f) => (f.issue ? [f.issue.id] : [])).join(',');
  useEffect(() => {
    if (!inFlightIds) return;
    let current = true;
    void attempt(() => estate.invoke('linear.prs', { roomId })).then((p) => p && current && setPrs(p));
    return () => {
      current = false;
    };
  }, [roomId, inFlightIds, linearState]);

  const byId = useMemo(
    () => new Map(issues?.state === 'ok' ? issues.issues.map((i) => [i.id, i]) : []),
    [issues],
  );
  // Issues already in flight or queued here aren't up next.
  const taken = useMemo(
    () =>
      new Set([
        ...(load?.inFlight ?? []).flatMap((f) => (f.issue ? [f.issue.id] : [])),
        ...(load?.queue ?? []).flatMap((q) => (q.args.issue ? [q.args.issue.id] : [])),
      ]),
    [load],
  );

  if (!room) return null;
  const inFlight = load?.inFlight ?? [];
  const queue = load?.queue ?? [];
  return (
    <section className="room-page">
      <header className="chat-header">
        <div>
          <h2>{room.name}</h2>
          <div className="chat-sub" title={room.path}>
            {room.kind === 'repo' ? 'Repo' : 'Workspace'} · {room.path}
          </div>
        </div>
        {linearState === 'signed-in' && room.linear && (
          <button className="btn small" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </header>
      <div className="rp-body">
        <LinearSource room={room} issues={issues} />

        {!latestWaits && <LatestFromMajordomo roomId={room.id} />}

        {waiting.length > 0 && (
          <>
            <h3>Waiting on you</h3>
            <ul className="ny-list rp-waiting">
              <NeedsYouRows rows={waiting} hideRoom />
            </ul>
          </>
        )}

        {others.length > 0 && (
          <>
            <h3>
              Threads <span className="rp-count">{others.length}</span>
            </h3>
            <ul className="rp-list">
              {others.map((t) => (
                <ThreadLine key={t.thread.id} summary={t} />
              ))}
            </ul>
          </>
        )}

        <h3>
          In flight{' '}
          <span className="rp-count">
            {inFlight.length}
            {load?.limit != null ? ` of ${load.limit}` : ''}
          </span>
        </h3>
        {inFlight.length === 0 ? (
          <p className="muted">Nothing is being planned or worked on here.</p>
        ) : (
          <ul className="rp-list">
            {inFlight.map((f) => (
              <InFlightRow
                key={inFlightKey(f)}
                f={f}
                issue={f.issue ? byId.get(f.issue.id) : undefined}
                prs={(f.issue && prs[f.issue.id]) || []}
              />
            ))}
          </ul>
        )}

        {queue.length > 0 && (
          <>
            <h3>
              Queued <span className="rp-count">{queue.length}</span>
            </h3>
            <ul className="rp-list">
              {queue.map((q, i) => (
                <QueuedRow
                  key={q.id}
                  q={q}
                  full={load?.full ?? false}
                  last={i === queue.length - 1}
                  issue={q.args.issue ? byId.get(q.args.issue.id) : undefined}
                />
              ))}
            </ul>
          </>
        )}

        <h3>Up next</h3>
        <UpNext room={room} issues={issues} taken={taken} />
      </div>
    </section>
  );
}
