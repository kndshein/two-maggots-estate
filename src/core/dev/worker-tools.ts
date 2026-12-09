// What a worker's session gets for dev servers: the dev_server tool, the
// shell guard that sends it there, and the line in its prompt saying so.

import { z } from 'zod';
import type { Agent, Room } from '../../shared/models';
import type { AppTool } from '../engines/types';
import { devScriptOf, devSetup } from './dev-config';
import type { DevServerService } from './dev-servers';
import { serveRefusal } from './serve-guard';

export const DEV_SERVER_PROMPT =
  " To run the room's dev server, use the dev_server tool, never the shell: it runs in your worktree, and the app stops it when it's no longer needed.";

/** The worker's own dev server: started side by side with others in its room (`self`). */
export function devServerTool(devServers: DevServerService, agentId: string): AppTool {
  return {
    name: 'dev_server',
    description:
      "Your dev server: the room's dev script run in your worktree, where the app sees and stops it. action start: starts it (or keeps the one you have) and waits until it answers, then gives its URL. Another agent's server may hold the room's port, so yours may get the next free one: use the URL it gives. action stop: stops it. action status: its URL and state, with its last lines of output.",
    input: { action: z.enum(['start', 'stop', 'status']) },
    // It runs the command in package.json, which the agent can edit: it asks, as a shell command would.
    ask: true,
    run: async (args) => {
      switch (args.action) {
        case 'start': {
          const s = await devServers.start(agentId, 'self');
          return `Your dev server answers at ${s.url} (port ${s.port}, Node ${s.node}, "${s.command}").`;
        }
        case 'stop':
          if (!devServers.get(agentId)) return 'You have no dev server running.';
          await devServers.stop(agentId);
          return 'Stopped your dev server.';
        default: {
          const s = devServers.get(agentId);
          if (!s) return 'You have no dev server running.';
          const state = s.status === 'crashed' ? `stopped: ${s.error ?? 'it exited'}` : s.status;
          return `Your dev server at ${s.url} is ${state} ("${s.command}", Node ${s.node}). Last output:\n${devServers.logs(agentId).split('\n').slice(-30).join('\n') || '(none)'}`;
        }
      }
    },
  };
}

/**
 * Refuses shell commands that start a dev server, for an agent whose room gets
 * one (so it has the tool to use instead). Read per command: package.json may change.
 */
export function shellGuard(agent: Agent, room: () => Room | undefined): (command: string) => string | null {
  return (command) => {
    const dir = servedDir(agent, room());
    return dir ? serveRefusal(command, devScriptOf(dir)) : null;
  };
}

/** The folder the agent's dev server would run in, or null when its room gets none. */
function servedDir(agent: Agent, room: Room | undefined): string | null {
  const dir = agent.worktreePath ?? room?.path;
  return room && dir && devSetup(dir, room.dev).ok ? dir : null;
}

/** A worker's session extras for dev servers (WorkerHooks.session). */
export function workerSession(devServers: DevServerService, agent: Agent, room: () => Room | undefined) {
  const serves = servedDir(agent, room()) !== null;
  return {
    appTools: [devServerTool(devServers, agent.id)],
    shellGuard: shellGuard(agent, room),
    prompt: serves ? DEV_SERVER_PROMPT : '',
  };
}
