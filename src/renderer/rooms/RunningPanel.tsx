// What the app runs for agents beside their sessions: their dev servers (ME-105),
// and background work still running at a check (ME-117).

import { useState } from 'react';
import type { DevServerInfo } from '../../shared/dev-servers';
import type { LongRunningWork } from '../../shared/models';
import { estate } from '../estate';
import { attempt, useAppState } from '../store/app';
import { useAgents } from '../store/agents';
import { useRooms } from '../store/rooms';
import { lab, r5Danger } from '../lab/flags';

/**
 * Starts the agent's server on its room's port, replacing whichever agent's
 * server had it (the person's start, unlike a worker's own, which goes side by side).
 */
export async function switchDevServer(agentId: string): Promise<void> {
  await attempt(() => estate.invoke('devServers.start', { agentId }));
}

/** Its label, and the agent status whose colour its dot borrows. */
const STATUS: Record<DevServerInfo['status'], { label: string; colour: string }> = {
  starting: { label: 'Starting', colour: 'starting' },
  running: { label: 'Running', colour: 'idle' },
  crashed: { label: 'Stopped', colour: 'error' },
};

/** What a server row offers, shared by the Running panel and the lab's room cards. */
export function useServerActions(server: DevServerInfo) {
  const roomPort = useRooms((s) => s.rooms.find((r) => r.id === server.roomId)?.dev.port ?? null);
  const [logs, setLogs] = useState<string | null>(null);
  const id = { agentId: server.agentId };
  const up = server.status !== 'crashed';
  return {
    up,
    /** The log text while shown, null while hidden. */
    logs,
    toggleLogs: async () => {
      if (logs !== null) return setLogs(null);
      const text = await attempt(() => estate.invoke('devServers.logs', id));
      if (text !== undefined) setLogs(text || 'No output yet.');
    },
    open: () => void attempt(() => estate.invoke('devServers.open', id)),
    stop: () => void attempt(() => estate.invoke('devServers.stop', id)),
    // A worker's own server beside the room's, or one that stopped: Switch puts it on the room's port.
    canSwitch: !up || roomPort !== server.port,
    switchIt: () => void switchDevServer(server.agentId),
    switchTitle: `Run it on ${server.roomName}'s port${roomPort ? ` (${roomPort})` : ''}, stopping the server there`,
  };
}

function ServerRow({ server }: { server: DevServerInfo }) {
  const select = useAgents((s) => s.select);
  const { up, logs, toggleLogs, open, stop, canSwitch, switchIt, switchTitle } = useServerActions(server);

  return (
    <li className="running-row">
      <div className="running-row-head">
        <span className={`dot status-${STATUS[server.status].colour}`} aria-hidden />
        <button className="running-row-agent" onClick={() => select(server.agentId)} title="Open its chat">
          {server.agentName}
        </button>
        <span className="running-row-where" title={`${server.command} · Node ${server.node}`}>
          {server.roomName} · :{server.port}
        </span>
        <span className="agent-status">{STATUS[server.status].label}</span>
      </div>
      {server.error && <p className="running-row-note">{server.error}</p>}
      <div className="running-row-actions">
        {server.status === 'running' && (
          <button className="link" onClick={open}>
            Open
          </button>
        )}
        <button className="link" onClick={() => void toggleLogs()} aria-expanded={logs !== null}>
          Logs
        </button>
        {canSwitch && (
          <button className="link" onClick={switchIt} title={switchTitle}>
            {up ? 'Switch' : 'Restart'}
          </button>
        )}
        <button className="link" data-intent={up ? r5Danger() : undefined} onClick={stop}>
          {up ? 'Stop' : 'Clear'}
        </button>
      </div>
      {logs !== null && <pre className="running-row-logs">{logs}</pre>}
    </li>
  );
}

/** Background work past a check: how long it's run, in whole checks, so the person can tell real from stuck. */
function WorkRow({ work }: { work: LongRunningWork }) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === work.agentId));
  const roomName = useRooms((s) => s.rooms.find((r) => r.id === agent?.roomId)?.name);
  const select = useAgents((s) => s.select);
  const minutes = Math.floor(work.runningMs / 60_000);
  return (
    <li className="running-row">
      <div className="running-row-head">
        <span className="dot status-waiting_background" aria-hidden />
        <button className="running-row-agent" onClick={() => select(work.agentId)} title="Open its chat">
          {agent?.name ?? 'An agent'}
        </button>
        <span className="running-row-where">{roomName ?? ''}</span>
        <span className="agent-status">Running {minutes}+ min</span>
      </div>
      <p className="running-row-note">{work.tasks.join(' · ')}</p>
      <div className="running-row-actions">
        <button
          className="link"
          data-intent={r5Danger()}
          onClick={() => void attempt(() => estate.invoke('agents.stopBackground', { id: work.agentId }))}
          title="Stop the work it runs in the background"
        >
          Stop
        </button>
      </div>
    </li>
  );
}

const NONE: never[] = [];

export function RunningPanel() {
  const all = useAppState((s) => s.devServers);
  // Round two's room cards show each room's servers.
  const servers = lab('r2-sidebar') ? [] : all;
  const allWork = useAppState((s) => s.longRunning);
  // Round four's room cards show their workers' background work (RoomCard's agents: not the lead, in a
  // listed room); the rest stays here. Only read with the flag on, so the real app doesn't re-render.
  const onCards = lab('r4-tasks');
  const agents = useAgents((s) => (onCards ? s.agents : NONE));
  const rooms = useRooms((s) => (onCards ? s.rooms : NONE));
  const work = onCards
    ? allWork.filter((w) => {
        const a = agents.find((x) => x.id === w.agentId);
        return !(a && a.role !== 'lead' && rooms.some((r) => r.id === a.roomId));
      })
    : allWork;
  if (servers.length === 0 && work.length === 0) return null;
  return (
    <section className="running" aria-label="Running">
      <h2 className="running-title">Running</h2>
      <ul className="running-list">
        {servers.map((s) => (
          <ServerRow key={s.agentId} server={s} />
        ))}
        {work.map((w) => (
          <WorkRow key={w.agentId} work={w} />
        ))}
      </ul>
    </section>
  );
}
