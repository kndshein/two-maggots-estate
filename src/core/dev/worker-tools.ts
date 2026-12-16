// What a worker's session gets for long-running processes: the dev_server
// tool, the shell guard that sends them there, and the line in its prompt
// saying so.

import { z } from 'zod';
import type { Agent, Room } from '../../shared/models';
import { DEV_SCRIPT_NAME, type DevServerInfo } from '../../shared/dev-servers';
import type { AppTool } from '../engines/types';
import { devScriptOf } from './dev-config';
import {
  LONGEST_WAIT_S,
  type DevServerService,
  type EnvRef,
  type ProcessSpec,
  type ReadyWhen,
} from './dev-servers';
import { workerRefusal } from './serve-guard';

export const DEV_SERVER_PROMPT =
  " Run anything that keeps running until stopped (a dev server, a watcher, a webhook listener, an Electron dev build) with the dev_server tool, never the shell: the app runs it where it can see and stop it, so it doesn't hold your task open. Builds and tests that end by themselves may run in the shell, in the background too.";

const envRef = z.union([
  z.object({ value: z.string() }).strict(),
  z.object({ file: z.string(), key: z.string() }).strict(),
  z.object({ command: z.string() }).strict(),
]);

/** One line on one of its processes. */
function describe(s: DevServerInfo): string {
  const where = s.url ? `at ${s.url}` : `(no port)`;
  const env = s.env.length ? `, env ${s.env.join(', ')}` : '';
  const state = s.status === 'crashed' ? `stopped: ${s.error ?? 'it exited'}` : s.status;
  return `"${s.name}" ${where} is ${state} ("${s.command}" in ${s.dir}, Node ${s.node}${env})`;
}

/** The worker's own processes: started side by side with others in its room (`self`). */
export function devServerTool(devServers: DevServerService, agentId: string): AppTool {
  return {
    name: 'dev_server',
    description: [
      'Your long-running processes, run where the app sees and stops them: dev servers, watchers, webhook listeners, Electron dev builds. Each has a name; without one it\'s "dev", the room\'s dev script.',
      "action start: starts it (or keeps the one you have running the same way) and waits until it's ready, then gives its URL if it has a port. Another agent's server may hold the room's port, so yours may get the next free one: use the URL it gives.",
      'command: what to run instead of the dev script; put {port} where its port goes (like --port {port}) to get a free one. It runs in the system shell (cmd.exe on Windows, not Git Bash): quote with double quotes, and pass variables with env, not VAR=value or $VAR. dir: one of your worktrees (or a folder in one) to run it in; default your own.',
      "ready: port (something answers on its port; the default when it has one), output (a line of its output matches the output pattern), or now (once it's running; the default without a port). wait: seconds it gets to be ready by port or output (default 90, up to 1800): give more to a command that builds first, like a production build before it starts. It counts at a start only: one already running or starting keeps its own.",
      'env: environment variables, each { value }, { file, key } (from a .env file, relative to dir) or { command } (its trimmed output). A value read from a file or a command is never stored or shown: it reads [NAME] in output, and is read again each time it starts (not when it is already running as asked). The command must not name one (%NAME% or $NAME), nor any script in the package.json in dir (each is checked, run or not): the program reads it from its environment. The scripts of a workspace package and files a script calls are not checked, so keep it out of those too. A { value } is written in this call, so it is in your chat: use it only for what is not secret.',
      'action stop: stops it, or every one of yours when no name is given. action status: its state and last lines of output, or a list of yours when no name is given.',
    ].join(' '),
    input: {
      action: z.enum(['start', 'stop', 'status']),
      name: z
        .string()
        .regex(/^[\w.-]{1,40}$/)
        .optional(),
      command: z.string().min(1).optional(),
      dir: z.string().min(1).optional(),
      ready: z.enum(['port', 'output', 'now']).optional(),
      output: z.string().min(1).optional(),
      wait: z.number().int().min(1).max(LONGEST_WAIT_S).optional(),
      env: z.record(z.string(), envRef).optional(),
    },
    // It runs a command the agent wrote or can edit (package.json): it asks, as a shell command would.
    ask: true,
    run: async (args) => {
      const name = (args.name as string | undefined) ?? DEV_SCRIPT_NAME;
      switch (args.action) {
        case 'start': {
          const s = await devServers.start(agentId, 'self', specOf(args, name));
          const where = s.url ? ` answers at ${s.url} (port ${s.port}),` : ' is running';
          return `Your "${s.name}"${where} in ${s.dir}, Node ${s.node}: "${s.command}".`;
        }
        case 'stop': {
          if (args.name === undefined) {
            const mine = devServers.ofAgent(agentId);
            if (!mine.length) return 'You have nothing running.';
            await devServers.stop(agentId);
            return `Stopped ${mine.map((s) => `"${s.name}"`).join(', ')}.`;
          }
          if (!devServers.get(agentId, name)) return `You have no "${name}" running.`;
          await devServers.stop(agentId, name);
          return `Stopped "${name}".`;
        }
        default: {
          if (args.name === undefined) {
            const mine = devServers.ofAgent(agentId);
            if (mine.length !== 1)
              return mine.length ? mine.map(describe).join('\n') : 'You have nothing running.';
          }
          const s = args.name === undefined ? devServers.ofAgent(agentId)[0] : devServers.get(agentId, name);
          if (!s) return `You have no "${name}" running.`;
          const logs = devServers.logs(agentId, s.name).split('\n').slice(-30).join('\n');
          return `${describe(s)}. Last output:\n${logs || '(none)'}`;
        }
      }
    },
  };
}

function specOf(args: Record<string, unknown>, name: string): ProcessSpec {
  if (args.ready === 'output' && !args.output)
    throw new Error('ready "output" needs output: the pattern to wait for.');
  if (args.output && args.ready !== undefined && args.ready !== 'output')
    throw new Error('output is only for ready "output".');
  const ready: ReadyWhen | undefined = args.output
    ? { output: args.output as string }
    : (args.ready as 'port' | 'now' | undefined);
  return {
    name,
    ...(args.command ? { command: args.command as string } : {}),
    ...(args.dir ? { dir: args.dir as string } : {}),
    ...(ready ? { ready } : {}),
    ...(args.wait !== undefined ? { waitSeconds: args.wait as number } : {}),
    ...(args.env ? { env: args.env as Record<string, EnvRef> } : {}),
  };
}

/** Refuses shell commands that keep running, naming the dev_server call to make. Read per command: package.json may change. */
export function shellGuard(agent: Agent, room: () => Room | undefined): (command: string) => string | null {
  return (command) => {
    const dir = agent.worktreePath ?? room()?.path;
    return workerRefusal(command, dir ? devScriptOf(dir) : null);
  };
}

/** A worker's session extras for long-running processes (WorkerHooks.session). */
export function workerSession(devServers: DevServerService, agent: Agent, room: () => Room | undefined) {
  return {
    appTools: [devServerTool(devServers, agent.id)],
    shellGuard: shellGuard(agent, room),
    prompt: DEV_SERVER_PROMPT,
  };
}
