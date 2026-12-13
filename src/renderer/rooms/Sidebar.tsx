import { useState, type ReactNode } from 'react';
import type { EngineId } from '../../shared/agent-events';
import type { Agent, Room } from '../../shared/models';
import { useShallow } from 'zustand/react/shallow';
import { ENGINE_LABEL, STATUS_LABEL } from '../status';
import { useAgents } from '../store/agents';
import { attempt, useAppState } from '../store/app';
import { useChat } from '../store/chat';
import { agentNeedsYou, useNeedsYou } from '../store/needs-you';
import { waitsOnMajordomo } from '../../shared/models';
import { useRooms } from '../store/rooms';
import { estate } from '../estate';
import { AddRoomDialog } from './AddRoomDialog';
import { RoomWaiting } from './RoomMessage';
import { RoomCount } from './RoomWork';
import { RunningPanel } from './RunningPanel';
import { useView } from '../store/view';
import { lab, labAny, useLabView, r5Danger } from '../lab/flags';
import { LabFoldButton, LabFoldedSummary, SHORT_STATUS } from '../lab/Sidebar';
import { glyph } from '../lab/icons';

/**
 * The lab's shorter labels with Moss's sidebar (ME-93 comparison lab). Read at
 * render, not at import: the lab frame sets its flags after modules load.
 */
const statusLabel = () => (lab('sidebar-m') ? SHORT_STATUS : STATUS_LABEL);

export function NewAgentForm({ room, onDone }: { room: Room; onDone: () => void }) {
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [engine, setEngine] = useState<EngineId>('claude');
  const logins = useAppState((s) => s.logins);
  const select = useAgents((s) => s.select);

  const create = async () => {
    const agent = await attempt(() =>
      estate.invoke('agents.create', {
        roomId: room.id,
        name: name.trim(),
        model: model.trim() || undefined,
        engine: engine as 'claude' | 'antigravity',
      }),
    );
    if (agent) {
      select(agent.id);
      onDone();
    }
  };

  return (
    <form
      className="new-agent"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) void create();
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Agent name"
        maxLength={80}
      />
      {logins.length > 1 && (
        <select
          className="engine-select"
          value={engine}
          onChange={(e) => setEngine(e.target.value as EngineId)}
          aria-label="Engine"
        >
          {logins.map((l) => (
            <option key={l.engine} value={l.engine} disabled={!l.ok} title={l.detail}>
              {l.displayName}
              {l.ok ? '' : ' (not ready)'}
            </option>
          ))}
        </select>
      )}
      <input
        value={model}
        onChange={(e) => setModel(e.target.value)}
        placeholder={
          engine === 'antigravity' ? 'Model (optional, like gemini-4-hydrogen)' : 'Model (optional)'
        }
        maxLength={100}
      />
      <div className="new-agent-actions">
        <button type="button" className="link" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="btn primary small" disabled={!name.trim()}>
          Add agent
        </button>
      </div>
    </form>
  );
}

/** Asks, then removes the room and its agents (not their files). */
export function removeRoom(room: Room, agentCount: number) {
  const what = agentCount
    ? `Remove "${room.name}" and its ${agentCount} agent(s), including their chat history? Files on disk are not touched.`
    : `Remove "${room.name}"? Files on disk are not touched.`;
  if (window.confirm(what)) void attempt(() => estate.invoke('rooms.remove', { id: room.id }));
}

function RoomItem({ room }: { room: Room }) {
  const agents = useAgents(
    useShallow((s) => s.agents.filter((a) => a.roomId === room.id && a.role !== 'lead')),
  );
  const selectedId = useAgents((s) => s.selectedId);
  const select = useAgents((s) => s.select);
  const permissions = useChat((s) => s.permissions);
  const waiting = useNeedsYou((s) => s.items);
  const panelOpen = useView((s) => s.panel !== null);
  const adding = useView((s) => s.adding?.kind === 'agent' && s.adding.roomId === room.id);
  const add = useView((s) => s.add);
  const showRoom = useView((s) => s.showRoom);
  const pageOpen = useView((s) => s.panel === 'room' && s.roomId === room.id);
  const folds = labAny('sidebar-b', 'sidebar-m');
  const folded = useLabView((s) => folds && Boolean(s.folded[room.id]));

  const remove = () => removeRoom(room, agents.length);

  return (
    <li className="room">
      <div className="room-head">
        {folds && <LabFoldButton roomId={room.id} name={room.name} />}
        <button
          className={`room-sign ${pageOpen ? 'selected' : ''}`}
          title={`${room.path}\nOpen this room’s page: its issues in flight, queued and up next`}
          aria-pressed={pageOpen}
          onClick={() => showRoom(room.id)}
        >
          {room.name}
        </button>
        <RoomWaiting roomId={room.id} />
        <RoomCount roomId={room.id} />
        <span className="room-kind">{room.kind}</span>
        <button
          className="icon"
          data-intent={r5Danger()}
          title="Remove room"
          aria-label={`Remove ${room.name}`}
          onClick={remove}
        >
          {glyph('close', '×')}
        </button>
      </div>
      {folded && <LabFoldedSummary roomId={room.id} />}
      <ul className="agent-list" hidden={folded}>
        {agents.map((a) => {
          const needsYou = agentNeedsYou(a.id, permissions, waiting);
          return (
            <li key={a.id}>
              <button
                className={`agent ${selectedId === a.id && !panelOpen ? 'selected' : ''}`}
                onClick={() => select(a.id)}
              >
                <span className={`dot status-${needsYou ? 'waiting_permission' : a.status}`} aria-hidden />
                <span className="agent-name">{a.name}</span>
                {a.engine !== 'claude' && <span className="engine-tag">{ENGINE_LABEL[a.engine]}</span>}
                <span className="agent-status">{needsYou ? 'Needs you' : statusLabel()[a.status]}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {folded ? null : adding ? (
        <NewAgentForm room={room} onDone={() => add(null)} />
      ) : (
        <button className="link add-agent" onClick={() => add({ kind: 'agent', roomId: room.id })}>
          + Add agent
        </button>
      )}
    </li>
  );
}

/** Whether the majordomo waits on the person: a prompt, a blocking question, or a decision not about a room. */
export function useMajordomoNeedsYou(lead: Agent | undefined): boolean {
  const waiting = useNeedsYou((s) =>
    Boolean(lead && s.items.some((i) => i.agentId === lead.id && waitsOnMajordomo(i))),
  );
  return useChat((s) => Boolean(lead && (s.permissions[lead.id]?.length ?? 0) > 0)) || waiting;
}

export function MajordomoItem() {
  const lead = useAgents((s) => s.agents.find((a) => a.role === 'lead'));
  const panelOpen = useView((s) => s.panel !== null);
  const selected = useAgents((s) => Boolean(lead && s.selectedId === lead.id)) && !panelOpen;
  const select = useAgents((s) => s.select);
  const needsYou = useMajordomoNeedsYou(lead);
  if (!lead) return null;
  return (
    <div className="majordomo-row">
      <button className={`agent majordomo ${selected ? 'selected' : ''}`} onClick={() => select(lead.id)}>
        <span className={`dot status-${needsYou ? 'waiting_permission' : lead.status}`} aria-hidden />
        <span className="agent-name">{lead.name}</span>
        <span className="agent-status">{needsYou ? 'Needs you' : statusLabel()[lead.status]}</span>
      </button>
      <RoomWaiting roomId={null} />
    </div>
  );
}

export function PanelButtons() {
  const count = useNeedsYou((s) => s.items.length);
  const panel = useView((s) => s.panel);
  const show = useView((s) => s.show);
  return (
    <>
      <button
        className={`agent needs-you-btn ${panel === 'needs-you' ? 'selected' : ''}`}
        onClick={() => show('needs-you')}
      >
        <span className="agent-name">Needs you</span>
        <span className={`ny-count ${count ? 'on' : ''}`}>{count}</span>
      </button>
      <button className={`agent ${panel === 'time' ? 'selected' : ''}`} onClick={() => show('time')}>
        <span className="agent-name">Time</span>
      </button>
    </>
  );
}

/** The sidebar's title and actions; `before` goes ahead of the title (the lab's hamburger). */
export function SidebarHead({ before }: { before?: ReactNode }) {
  const add = useView((s) => s.add);
  const settingsOpen = useView((s) => s.panel === 'settings');
  const show = useView((s) => s.show);
  return (
    <div className="sidebar-head">
      {before}
      <h1>Two Maggots Estate</h1>
      <div className="sidebar-head-actions">
        <button className="btn small" onClick={() => add({ kind: 'room' })} title="Add a room (Ctrl+K)">
          + Room
        </button>
        <button
          className={`icon settings-btn ${settingsOpen ? 'on' : ''}`}
          onClick={() => show('settings')}
          title="Settings (Ctrl+,)"
          aria-label="Settings"
          aria-pressed={settingsOpen}
        >
          {glyph('settings', '⚙')}
        </button>
      </div>
    </div>
  );
}

/** Each room as `item` draws it, or a hint while there are none. */
export function RoomList({ item }: { item: (room: Room) => ReactNode }) {
  const rooms = useRooms((s) => s.rooms);
  return rooms.length === 0 ? (
    <p className="hint sidebar-empty">Add a room to get started. A room is a repo or a workspace folder.</p>
  ) : (
    <ul className="room-list">{rooms.map(item)}</ul>
  );
}

export function Sidebar() {
  const dialog = useView((s) => s.adding?.kind === 'room');
  const add = useView((s) => s.add);

  return (
    <nav className="sidebar" aria-label="Rooms">
      <SidebarHead />
      <MajordomoItem />
      <PanelButtons />
      <RunningPanel />
      <RoomList item={(r) => <RoomItem key={r.id} room={r} />} />
      {dialog && <AddRoomDialog onClose={() => add(null)} />}
    </nav>
  );
}
