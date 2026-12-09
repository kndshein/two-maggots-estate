// Update actions used from more than one place: Settings, the status bar and
// the command palette.

import type { DevServerInfo } from '../shared/dev-servers';
import type { UpdateStatus } from '../shared/ipc';
import type { Agent } from '../shared/models';
import { estate } from './estate';
import { BUSY_STATUSES } from './status';
import { attempt, useAppState } from './store/app';
import { useAgents } from './store/agents';

/** Whether Update now can start: not while a check or download is under way, or once one is ready. */
export function canCheck(update: UpdateStatus | null): boolean {
  return update?.state === 'idle' || update?.state === 'up-to-date' || update?.state === 'failed';
}

/** Checks for a newer release now; Settings shows how it goes, from main's update-status events. */
export async function checkForUpdate(): Promise<void> {
  await attempt(() => estate.invoke('updates.check', {}));
}

/**
 * What the restart asks first when agents are working or dev servers are up,
 * or null to restart straight away.
 */
export function restartQuestion(agents: Agent[], servers: DevServerInfo[] = []): string | null {
  const n = agents.filter((a) => BUSY_STATUSES.includes(a.status)).length;
  const s = servers.filter((d) => d.status !== 'crashed').length;
  if (n === 0 && s === 0) return null;
  const parts = [
    ...(n ? [n === 1 ? '1 agent is mid-task' : `${n} agents are mid-task`] : []),
    ...(s ? [s === 1 ? '1 dev server is running' : `${s} dev servers are running`] : []),
  ];
  const what = parts.join(' and ');
  return `${what[0]!.toUpperCase()}${what.slice(1)}. Restarting to update stops ${n + s === 1 ? 'it' : 'them'}, as quitting does. Restart anyway?`;
}

/**
 * Restarts into the downloaded version, asking first if agents are working.
 * Does nothing while a restart is already under way (quitting can take a few
 * seconds), wherever that one was clicked.
 */
export async function restartToUpdate(): Promise<void> {
  const app = useAppState.getState();
  if (app.restarting) return;
  const question = restartQuestion(useAgents.getState().agents, app.devServers);
  if (question && !window.confirm(question)) return;
  app.setRestarting(true);
  const started = await attempt(async () => {
    await estate.invoke('updates.restart', {});
    return true;
  });
  if (!started) app.setRestarting(false);
}

/** For a Restart to update button: whether a restart is under way, and the click. */
export function useRestartToUpdate(): { restarting: boolean; restart: () => void } {
  const restarting = useAppState((s) => s.restarting);
  return { restarting, restart: () => void restartToUpdate() };
}
