// The sidebar: the majordomo, Needs-you and Time, background work no room card
// holds, and a card per room. Collapsed (Ctrl+B, or the menu button), it's a strip
// of the same: the majordomo's crown, the Needs-you count, Time, a tile per room by
// its acronym, and settings.

import type { ReactNode } from 'react';
import type { Room } from '../../shared/models';
import { Icon } from '../icons';
import { onRoomCard, useAgents } from '../store/agents';
import { useChat } from '../store/chat';
import { agentNeedsYou, useNeedsYou, waitsOnPerson } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';
import { acronyms } from './acronyms';
import { AddRoomDialog } from './AddRoomDialog';
import { MajordomoPill, pillState, useMajordomoNeedsYou } from './AgentPill';
import { RoomCard } from './RoomCard';
import { RunningPanel } from './RunningPanel';

function PanelButtons() {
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

/** Opens or collapses the sidebar. */
function MenuToggle({ collapsed }: { collapsed: boolean }) {
  const setCollapsed = useView((s) => s.setCollapsed);
  const what = collapsed ? 'Show the sidebar (Ctrl+B)' : 'Collapse the sidebar (Ctrl+B)';
  return (
    <button className="burger" title={what} aria-label={what} onClick={() => setCollapsed(!collapsed)}>
      <Icon name="menu" />
    </button>
  );
}

function SidebarHead() {
  const add = useView((s) => s.add);
  const settingsOpen = useView((s) => s.panel === 'settings');
  const show = useView((s) => s.show);
  return (
    <div className="sidebar-head">
      <MenuToggle collapsed={false} />
      <MajordomoPill />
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
          <Icon name="settings" />
        </button>
      </div>
    </div>
  );
}

/** Each room as `item` draws it, or a hint while there are none. */
function RoomList({ item }: { item: (room: Room) => ReactNode }) {
  const rooms = useRooms((s) => s.rooms);
  return rooms.length === 0 ? (
    <p className="hint sidebar-empty">Add a room to get started. A room is a repo or a workspace folder.</p>
  ) : (
    <ul className="room-list">{rooms.map(item)}</ul>
  );
}

function OpenSidebar() {
  const dialog = useView((s) => s.adding?.kind === 'room');
  const add = useView((s) => s.add);
  return (
    <nav className="sidebar room-nav" aria-label="Rooms">
      <SidebarHead />
      <div className="sidebar-top">
        <PanelButtons />
        <RunningPanel />
      </div>
      <RoomList item={(r) => <RoomCard key={r.id} room={r} />} />
      {dialog && <AddRoomDialog onClose={() => add(null)} />}
    </nav>
  );
}

/**
 * Collapsed: the majordomo, Needs-you, Time, a tile per room by its acronym, settings.
 * A tile runs its border exactly when its pill would show working.
 */
function Strip() {
  const agents = useAgents((s) => s.agents);
  const select = useAgents((s) => s.select);
  const lead = agents.find((a) => a.role === 'lead');
  const leadNeedsYou = useMajordomoNeedsYou(lead);
  const rooms = useRooms((s) => s.rooms);
  const items = useNeedsYou((s) => s.items);
  const permissions = useChat((s) => s.permissions);
  const show = useView((s) => s.show);
  const showRoom = useView((s) => s.showRoom);
  const panel = useView((s) => s.panel);
  const openRoom = useView((s) => (s.panel === 'room' ? s.roomId : null));
  const waits = new Set(items.flatMap(waitsOnPerson));
  const short = acronyms(rooms);
  const count = items.length;
  return (
    <nav className="strip" aria-label="Rooms">
      <MenuToggle collapsed />
      {lead && (
        <button
          className={`strip-btn strip-lead name-lead-bg${pillState(lead, leadNeedsYou) === 'working' ? ' working' : ''}`}
          title={lead.name}
          aria-label={lead.name}
          onClick={() => select(lead.id)}
        >
          <span className="crown" aria-hidden />
        </button>
      )}
      <button
        className={`strip-btn strip-ny ${panel === 'needs-you' ? 'on' : ''}${count ? ' has' : ''}`}
        title="Needs you"
        aria-label={`Needs you: ${count}`}
        onClick={() => show('needs-you')}
      >
        <span className={`ny-count ${count ? 'on' : ''}`}>{count}</span>
      </button>
      <button
        className={`strip-btn strip-time ${panel === 'time' ? 'on' : ''}`}
        title="Time"
        aria-label="Time"
        onClick={() => show('time')}
      >
        <Icon name="clock" />
      </button>
      <div className="strip-rooms">
        {rooms.map((r) => {
          const working = agents.some(
            (a) => onRoomCard(a, r.id) && pillState(a, agentNeedsYou(a.id, permissions, items)) === 'working',
          );
          const label = `${r.name}${waits.has(r.id) ? ': waiting on you' : working ? ': an agent is working' : ''}`;
          return (
            <button
              key={r.id}
              className={`room-acronym${waits.has(r.id) ? ' waits' : ''}${openRoom === r.id ? ' on' : ''}${working ? ' working' : ''}`}
              title={label}
              aria-label={label}
              onClick={() => showRoom(r.id)}
            >
              {short.get(r.id)}
            </button>
          );
        })}
      </div>
      <button
        className="strip-btn strip-end"
        title="Settings (Ctrl+,)"
        aria-label="Settings"
        onClick={() => show('settings')}
      >
        <Icon name="settings" />
      </button>
    </nav>
  );
}

export function Sidebar() {
  const collapsed = useView((s) => s.collapsed);
  return collapsed ? <Strip /> : <OpenSidebar />;
}
