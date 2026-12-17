// A room in the sidebar: its name, buttons to open its folder, its agents as pills,
// its dev servers and its workers' background work, and how many issues it has in
// flight. The card turns yellow while something about the room waits on the person, with
// a strip on top that goes to it: in its thread, or in the majordomo's chat.

import type { MouseEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { DEV_SCRIPT_NAME, type DevServerInfo } from '../../shared/dev-servers';
import { editorName } from '../../shared/editors';
import type { LongRunningWork, Room } from '../../shared/models';
import { estate } from '../estate';
import { Icon, type IconName } from '../icons';
import { Menu } from '../Menu';
import { onRoomCard, useAgents } from '../store/agents';
import { attempt, useAppState } from '../store/app';
import { useRoomWaitingAsk } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useThreads } from '../store/threads';
import { useSettings } from '../store/settings';
import { useView } from '../store/view';
import { AgentPill } from './AgentPill';
import { loadText, loadTitle } from './RoomWork';
import { useServerActions, useWorkActions } from './RunningPanel';
import { NewAgentForm } from './NewAgentForm';
import { showInChat } from './RoomMessage';

const stop = (e: MouseEvent) => e.stopPropagation();

function IconButton({
  label,
  onClick,
  intent,
  icon,
}: {
  label: string;
  onClick: () => void;
  /** What the action does, for its hover colour. */
  intent?: 'danger';
  icon: IconName;
}) {
  return (
    <button className="icon-btn" title={label} aria-label={label} data-intent={intent} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

/**
 * Joined to the top of a yellow card: goes to the oldest ask about the room
 * that waits on the person, in its thread (the arrow) or in the majordomo's
 * chat (the crown). The crown shows only when a message of the majordomo's
 * asked it: an agent's prompt or a crew offer it never put to them has none
 * there to go to, and the arrow still opens its thread.
 */
export function WaitingStrip({ target }: { target: NonNullable<ReturnType<typeof useRoomWaitingAsk>> }) {
  const { threadId, messageId } = target;
  const showThread = () => useView.getState().showThread(threadId, messageId);
  return (
    <div className="room-card-waiting">
      <span className="room-card-waiting-label">Waiting on you</span>
      <div className="room-card-waiting-go" onClick={stop}>
        <IconButton label="Go to it in its thread" icon="up" onClick={showThread} />
        {messageId && (
          <button
            className="icon-btn"
            title="Go to it in the majordomo’s chat"
            aria-label="Go to it in the majordomo’s chat"
            onClick={() => showInChat(messageId)}
          >
            <span className="crown" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

function ServerLine({ server }: { server: DevServerInfo }) {
  const {
    up,
    logs,
    toggleLogs,
    canOpen,
    open,
    stop: stopServer,
    canSwitch,
    switchIt,
    switchTitle,
  } = useServerActions(server);
  const dev = server.name === DEV_SCRIPT_NAME;
  // The dev script by its port, as before; another process by its name, and its port if it has one.
  const label =
    dev && server.port !== null
      ? `:${server.port}`
      : `${server.name}${server.port === null ? '' : ` :${server.port}`}`;
  const what = [
    `${server.agentName}’s ${dev ? 'server' : `“${server.name}”`} · ${server.command} · Node ${server.node}`,
    server.env.length ? `Env: ${server.env.join(', ')}` : '',
    server.error,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <div className={`server server-${server.status}`} onClick={stop}>
      <div className="server-line">
        <button
          className="server-port"
          title={canOpen && server.status === 'running' ? `Open in the browser\n${what}` : what}
          disabled={!canOpen || server.status !== 'running'}
          onClick={open}
        >
          {label}
        </button>
        {server.status !== 'running' && (
          <span className="server-state">{server.status === 'starting' ? 'starting' : 'stopped'}</span>
        )}
        <button
          className="icon-btn"
          title="Logs"
          aria-label={`Logs for ${label}`}
          aria-expanded={logs !== null}
          onClick={() => void toggleLogs()}
        >
          <Icon name="logs" />
        </button>
        {canSwitch && (
          <IconButton
            label={`${up ? 'Switch' : 'Restart'}: ${switchTitle}`}
            icon="refresh"
            onClick={switchIt}
          />
        )}
        <IconButton
          label={`${up ? 'Stop' : 'Clear'} ${label}`}
          intent={up ? 'danger' : undefined}
          icon="stop"
          onClick={stopServer}
        />
      </div>
      {logs !== null && <pre className="server-logs">{logs}</pre>}
    </div>
  );
}

/** A worker's background work past a check, with how long it's run so the person can tell real from stuck. */
function TaskLine({ work }: { work: LongRunningWork }) {
  const { agentName, minutes, stopTitle, stop: stopWork } = useWorkActions(work);
  const what = `${agentName}’s background work · running ${minutes}+ min`;
  return (
    <div className="server task" onClick={stop}>
      <div className="server-line">
        <span className="task-what" title={`${work.tasks.join('\n')}\n${what}`}>
          {work.tasks.join(' · ')}
        </span>
        <span className="server-state">{minutes}+ min</span>
        <IconButton label={stopTitle} intent="danger" icon="stop" onClick={stopWork} />
      </div>
    </div>
  );
}

/** The room's folder in Explorer, and in the code editor Settings names. */
function OpenButtons({ room }: { room: Room }) {
  const editor = useSettings((s) => s.settings?.['rooms.editor']);
  const open = (where: 'explorer' | 'editor') =>
    void attempt(() => estate.invoke('rooms.open', { id: room.id, where }));
  return (
    <>
      <IconButton label={`Open in Explorer\n${room.path}`} icon="folder" onClick={() => open('explorer')} />
      <IconButton
        label={`Open in ${editor ? editorName(editor) : 'the code editor'} (change it in Settings)\n${room.path}`}
        icon="code"
        onClick={() => open('editor')}
      />
    </>
  );
}

/** Asks, then removes the room and its agents (not their files). */
function removeRoom(room: Room, agentCount: number) {
  const what = agentCount
    ? `Remove "${room.name}" and its ${agentCount} agent(s), including their chat history? Files on disk are not touched.`
    : `Remove "${room.name}"? Files on disk are not touched.`;
  if (window.confirm(what)) void attempt(() => estate.invoke('rooms.remove', { id: room.id }));
}

export function RoomCard({ room }: { room: Room }) {
  const agents = useAgents(useShallow((s) => s.agents.filter((a) => onRoomCard(a, room.id))));
  const servers = useAppState(useShallow((s) => s.devServers.filter((d) => d.roomId === room.id)));
  const agentIds = new Set(agents.map((a) => a.id));
  const work = useAppState(useShallow((s) => s.longRunning.filter((w) => agentIds.has(w.agentId))));
  const waiting = useRoomWaitingAsk(room.id);
  const load = useRooms((s) => s.load[room.id]);
  const count = load && loadText(load);
  // A string, so a thread changing re-renders the card only when its plans' titles do.
  const loadTip = useThreads((s) => load && loadTitle(load, s.threads));
  const pageOpen = useView((s) => s.panel === 'room' && s.roomId === room.id);
  const showRoom = useView((s) => s.showRoom);
  const adding = useView((s) => s.adding?.kind === 'agent' && s.adding.roomId === room.id);
  const add = useView((s) => s.add);

  const remove = () => removeRoom(room, agents.length);
  const addAgent = () => add({ kind: 'agent', roomId: room.id });

  return (
    <li
      className={`room-card${waiting ? ' waits' : ''}${pageOpen ? ' selected' : ''}`}
      onClick={() => showRoom(room.id)}
    >
      {waiting && <WaitingStrip target={waiting} />}
      <div className="room-card-head">
        <button
          className="room-card-title"
          title={`${room.path}\nOpen this room’s page`}
          aria-current={pageOpen ? 'page' : undefined}
        >
          {room.name}
        </button>
        <div className="room-card-open" onClick={stop}>
          <OpenButtons room={room} />
        </div>
        <div onClick={stop}>
          <Menu buttonClass="icon-btn">
            {(close) => (
              <>
                {agents.length > 0 && (
                  <button role="menuitem" onClick={() => (addAgent(), close())}>
                    Add agent
                  </button>
                )}
                <button role="menuitem" className="menu-danger" onClick={() => (close(), remove())}>
                  Remove room
                </button>
              </>
            )}
          </Menu>
        </div>
      </div>
      {(agents.length > 0 || !adding) && (
        <div className="pills">
          {agents.map((a) => (
            <AgentPill key={a.id} agent={a} />
          ))}
          {agents.length === 0 && (
            <button
              className="link room-card-add"
              onClick={(e) => {
                e.stopPropagation();
                addAgent();
              }}
            >
              + Add agent
            </button>
          )}
        </div>
      )}
      {servers.map((s) => (
        <ServerLine key={`${s.agentId}:${s.name}`} server={s} />
      ))}
      {work.map((w) => (
        <TaskLine key={w.agentId} work={w} />
      ))}
      {count && (
        <div className="load-count" title={loadTip ?? undefined}>
          Issues {count}
        </div>
      )}
      {adding && (
        <div onClick={stop}>
          <NewAgentForm room={room} onDone={() => add(null)} />
        </div>
      )}
    </li>
  );
}
