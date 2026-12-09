// What the app runs for agents beside their sessions: their dev servers (ME-105).

import { useState } from 'react';
import type { DevServerInfo } from '../../shared/dev-servers';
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
    <li className="dev-server">
      <div className="dev-server-head">
        <span className={`dot status-${STATUS[server.status].colour}`} aria-hidden />
        <button className="dev-server-agent" onClick={() => select(server.agentId)} title="Open its chat">
          {server.agentName}
        </button>
        <span className="dev-server-where" title={`${server.command} · Node ${server.node}`}>
          {server.roomName} · :{server.port}
        </span>
        <span className="agent-status">{STATUS[server.status].label}</span>
      </div>
      {server.error && <p className="dev-server-error">{server.error}</p>}
      <div className="dev-server-actions">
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
      {logs !== null && <pre className="dev-server-logs">{logs}</pre>}
    </li>
  );
}

export function RunningPanel() {
  const servers = useAppState((s) => s.devServers);
  if (servers.length === 0) return null;
  return (
    <section className="running" aria-label="Running">
      <h2 className="running-title">Running</h2>
      <ul className="running-list">
        {servers.map((s) => (
          <ServerRow key={s.agentId} server={s} />
        ))}
      </ul>
    </section>
  );
}
