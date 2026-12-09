// What the app runs for agents beside their sessions: their dev servers (ME-105),
// and background work still running at a check (ME-117).

import { useState } from 'react';
import type { DevServerInfo } from '../../shared/dev-servers';
import type { LongRunningWork } from '../../shared/models';
import { estate } from '../estate';
import { attempt, useAppState } from '../store/app';
import { useAgents } from '../store/agents';
import { useRooms } from '../store/rooms';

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

function ServerRow({ server }: { server: DevServerInfo }) {
  const roomPort = useRooms((s) => s.rooms.find((r) => r.id === server.roomId)?.dev.port ?? null);
  const select = useAgents((s) => s.select);
  const [logs, setLogs] = useState<string | null>(null);
  const id = { agentId: server.agentId };
  const up = server.status !== 'crashed';
  // A worker's own server beside the room's, or one that stopped: Switch puts it on the room's port.
  const canSwitch = !up || roomPort !== server.port;

  const toggleLogs = async () => {
    if (logs !== null) return setLogs(null);
    const text = await attempt(() => estate.invoke('devServers.logs', id));
    if (text !== undefined) setLogs(text || 'No output yet.');
  };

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
          <button className="link" onClick={() => void attempt(() => estate.invoke('devServers.open', id))}>
            Open
          </button>
        )}
        <button className="link" onClick={() => void toggleLogs()} aria-expanded={logs !== null}>
          Logs
        </button>
        {canSwitch && (
          <button
            className="link"
            onClick={() => void switchDevServer(server.agentId)}
            title={`Run it on ${server.roomName}'s port${roomPort ? ` (${roomPort})` : ''}, stopping the server there`}
          >
            {up ? 'Switch' : 'Restart'}
          </button>
        )}
        <button className="link" onClick={() => void attempt(() => estate.invoke('devServers.stop', id))}>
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
          onClick={() => void attempt(() => estate.invoke('agents.stopBackground', { id: work.agentId }))}
          title="Stop the work it runs in the background"
        >
          Stop
        </button>
      </div>
    </li>
  );
}

export function RunningPanel() {
  const servers = useAppState((s) => s.devServers);
  const work = useAppState((s) => s.longRunning);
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
