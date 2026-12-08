// A room's issues in flight against its limit, and the work queued for space,
// under the room in the sidebar. (A full room page comes later.)

import { useState } from 'react';
import type { QueuedWork, RoomLoad } from '../../shared/models';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt } from '../store/app';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';

/** Like "2/2 · 1 queued", or "3/2" over a lowered limit; ∞ for a room without one. */
export function loadText(load: RoomLoad): string {
  const count = `${load.inFlight.length}/${load.limit ?? '∞'}`;
  return load.queue.length ? `${count} · ${load.queue.length} queued` : count;
}

const isFull = (load: RoomLoad) => load.limit !== null && load.inFlight.length >= load.limit;

/** Shows the room's list in the sidebar, unfolded, and scrolls to it. */
export function openQueue(roomId: string): void {
  useView.getState().foldWork(roomId, false);
  requestAnimationFrame(() =>
    document.getElementById(`room-work-${roomId}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
  );
}

/** The count in the room's header; it folds the list away and back. */
export function RoomCount({ roomId }: { roomId: string }) {
  const load = useRooms((s) => s.load[roomId]);
  const folded = useView((s) => Boolean(s.workFolded[roomId]));
  const fold = useView((s) => s.foldWork);
  if (!load) return null;
  const over = load.limit !== null && load.inFlight.length > load.limit;
  const empty = !load.inFlight.length && !load.queue.length;
  return (
    <button
      className={`room-load ${isFull(load) ? 'full' : ''} ${over ? 'over' : ''}`}
      title={`Issues in flight / this room's limit${empty ? '' : folded ? ' (click to show them)' : ' (click to hide them)'}`}
      aria-expanded={empty ? undefined : !folded}
      disabled={empty}
      onClick={() => fold(roomId, !folded)}
    >
      {loadText(load)}
    </button>
  );
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await attempt(fn);
    setBusy(false);
  };
  return [busy, run] as const;
}

function QueuedRow({ q, load, roomName }: { q: QueuedWork; load: RoomLoad; roomName: string }) {
  const agent = useAgents((s) => (q.args.agent ? s.agents.find((a) => a.id === q.args.agent) : undefined));
  const [busy, run] = useBusy();
  const last = q.position === load.queue.length;
  // More work on an issue already in flight there isn't held back.
  const full = isFull(load) && !load.inFlight.some((f) => f.issue.id === q.args.issue.id);
  const who = q.args.agent ? (agent?.name ?? 'archived agent') : 'new agent';
  const start = (anyway: boolean) => {
    if (
      anyway &&
      !window.confirm(
        `${roomName} is full (${load.inFlight.length}/${load.limit}). Start ${q.args.issue.id} anyway, going over its limit?`,
      )
    )
      return;
    void run(() => estate.invoke('queue.start', { id: q.id, anyway }));
  };
  return (
    <li className="work-item">
      <div className="work-line">
        <span className="work-pos">{q.position}.</span>
        <a href={q.args.issue.url} target="_blank" rel="noreferrer" title={q.args.issue.title}>
          {q.args.issue.id}
        </a>
        <span className="work-who" title={q.args.task}>
          {who}
        </span>
      </div>
      <div className="work-actions">
        {full ? (
          <button className="link" disabled={busy} onClick={() => start(true)}>
            Start anyway
          </button>
        ) : (
          <button className="link" disabled={busy} onClick={() => start(false)}>
            Start
          </button>
        )}
        <button
          className="icon small"
          disabled={busy || q.position === 1}
          aria-label={`Move ${q.args.issue.id} up`}
          title="Move up"
          onClick={() => void run(() => estate.invoke('queue.move', { id: q.id, by: -1 }))}
        >
          ↑
        </button>
        <button
          className="icon small"
          disabled={busy || last}
          aria-label={`Move ${q.args.issue.id} down`}
          title="Move down"
          onClick={() => void run(() => estate.invoke('queue.move', { id: q.id, by: 1 }))}
        >
          ↓
        </button>
        <button
          className="link"
          disabled={busy}
          onClick={() =>
            window.confirm(
              `Drop the queued work on ${q.args.issue.id}? The Majordomo will have to hand it out again.`,
            ) && void run(() => estate.invoke('queue.drop', { id: q.id }))
          }
        >
          Drop
        </button>
      </div>
    </li>
  );
}

function InFlightRow({ f }: { f: RoomLoad['inFlight'][number] }) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === f.workerAgentId));
  const select = useAgents((s) => s.select);
  const [busy, run] = useBusy();
  const done = () =>
    window.confirm(
      `Mark ${f.issue.id} done? Its time is closed, and the Majordomo sets it to done in Linear and logs the time.`,
    ) && void run(() => estate.invoke('time.done', { issueId: f.issue.id }));
  const release = () =>
    window.confirm(
      `Stop counting ${f.issue.id} in this room? It counts again if it's handed out again. Nothing else changes.`,
    ) && void run(() => estate.invoke('issues.release', { issueId: f.issue.id }));
  return (
    <li className="work-item">
      <div className="work-line">
        <a href={f.issue.url} target="_blank" rel="noreferrer" title={f.issue.title}>
          {f.issue.id}
        </a>
        {agent ? (
          <button className="link work-who" onClick={() => select(agent.id)}>
            {agent.name}
          </button>
        ) : (
          <span className="work-who">archived agent</span>
        )}
      </div>
      <div className="work-actions">
        <button className="link" disabled={busy} onClick={done}>
          Done
        </button>
        <button className="link" disabled={busy} onClick={release}>
          Stop counting
        </button>
      </div>
    </li>
  );
}

/** The room's issues in flight and its queue, unless folded away or empty. */
export function RoomWork({ roomId, roomName }: { roomId: string; roomName: string }) {
  const load = useRooms((s) => s.load[roomId]);
  const folded = useView((s) => Boolean(s.workFolded[roomId]));
  if (!load || folded || (!load.inFlight.length && !load.queue.length)) return null;
  return (
    <div className="room-work" id={`room-work-${roomId}`}>
      {load.inFlight.length > 0 && (
        <>
          <div className="work-label">In flight</div>
          <ul className="work-list">
            {load.inFlight.map((f) => (
              <InFlightRow key={f.issue.id} f={f} />
            ))}
          </ul>
        </>
      )}
      {load.queue.length > 0 && (
        <>
          <div className="work-label">Queued</div>
          <ul className="work-list">
            {load.queue.map((q) => (
              <QueuedRow key={q.id} q={q} load={load} roomName={roomName} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
