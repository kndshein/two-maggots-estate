// What the app runs for agents beside their sessions: their dev servers and other processes (ME-105, ME-159),
// and background work still running at a check (ME-117). Both show on their room's
// card; the Running panel keeps the background work no card holds.

import { useState } from 'react';
import { DEV_SCRIPT_NAME, type DevServerInfo } from '../../shared/dev-servers';
import type { LongRunningWork } from '../../shared/models';
import { estate } from '../estate';
import { attempt, useAppState } from '../store/app';
import { onRoomCard, useAgents } from '../store/agents';
import { useRooms } from '../store/rooms';

/**
 * Starts the agent's server on its room's port, replacing whichever agent's
 * server had it (the person's start, unlike a worker's own, which goes side by side).
 */
export async function switchDevServer(agentId: string): Promise<void> {
  await attempt(() => estate.invoke('devServers.start', { agentId }));
}

/** What a server line on a room card offers. */
export function useServerActions(server: DevServerInfo) {
  const roomPort = useRooms((s) => s.rooms.find((r) => r.id === server.roomId)?.dev.port ?? null);
  const [logs, setLogs] = useState<string | null>(null);
  const id = { agentId: server.agentId, name: server.name };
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
    canOpen: up && server.url !== null,
    open: () => void attempt(() => estate.invoke('devServers.open', id)),
    stop: () => void attempt(() => estate.invoke('devServers.stop', id)),
    // A worker's own dev script beside the room's, or one that stopped: Switch puts it on the room's port.
    // Only the dev script goes there; the agent's other processes keep their own ports. One with
    // no port (an Electron dev build) has nothing to switch to while it runs.
    canSwitch: server.name === DEV_SCRIPT_NAME && (!up || (server.port !== null && roomPort !== server.port)),
    switchIt: () => void switchDevServer(server.agentId),
    switchTitle: `Run it on ${server.roomName}'s port${roomPort ? ` (${roomPort})` : ''}, stopping the server there`,
  };
}

/** What a background work line (on a room card or here) shows and offers. */
export function useWorkActions(work: LongRunningWork) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === work.agentId));
  return {
    agent,
    agentName: agent?.name ?? 'An agent',
    minutes: Math.floor(work.runningMs / 60_000),
    stopTitle: 'Stop the work it runs in the background',
    stop: () => void attempt(() => estate.invoke('agents.stopBackground', { id: work.agentId })),
  };
}

/** Background work past a check: how long it's run, in whole minutes, so the person can tell real from stuck. */
function WorkRow({ work }: { work: LongRunningWork }) {
  const { agent, agentName, minutes, stopTitle, stop } = useWorkActions(work);
  const roomName = useRooms((s) => s.rooms.find((r) => r.id === agent?.roomId)?.name);
  const select = useAgents((s) => s.select);
  return (
    <li className="running-row">
      <div className="running-row-head">
        <span className="dot status-waiting_background" aria-hidden />
        <button className="running-row-agent" onClick={() => select(work.agentId)} title="Open its chat">
          {agentName}
        </button>
        <span className="running-row-where">{roomName ?? ''}</span>
        <span className="agent-status">Running {minutes}+ min</span>
      </div>
      <p className="running-row-note">{work.tasks.join(' · ')}</p>
      <div className="running-row-actions">
        <button className="link" data-intent="danger" onClick={stop} title={stopTitle}>
          Stop
        </button>
      </div>
    </li>
  );
}

export function RunningPanel() {
  const allWork = useAppState((s) => s.longRunning);
  const agents = useAgents((s) => s.agents);
  const rooms = useRooms((s) => s.rooms);
  // What no room's card shows: the majordomo's, or a worker's in a room since removed.
  const work = allWork.filter((w) => {
    const a = agents.find((x) => x.id === w.agentId);
    return !(a && rooms.some((r) => onRoomCard(a, r.id)));
  });
  if (work.length === 0) return null;
  return (
    <section className="running" aria-label="Running">
      <h2 className="running-title">Running</h2>
      <ul className="running-list">
        {work.map((w) => (
          <WorkRow key={w.agentId} work={w} />
        ))}
      </ul>
    </section>
  );
}
