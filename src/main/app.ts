// Wires core together for the main process. No Electron window code here, so
// tests and e2e can build the same graph.

import { join } from 'node:path';
import { AgentManager, DEFAULT_CONCURRENCY } from '../core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../core/db';
import { ClaudeEngine } from '../core/engines/claude/engine';
import type { EngineId, EngineInfo, LoginStatus } from '../core/engines/types';
import { EventHub } from '../core/events/event-hub';
import { LeadService } from '../core/lead/lead-service';
import { RoomRegistry } from '../core/rooms/room-registry';
import { TerminalService, type SpawnPty, type TerminalEvents } from '../core/terminal/terminal-service';
import type { EngineLogin } from '../shared/ipc';
import { DB_FILE } from './legacy-data';

export interface App {
  repos: Repos;
  hub: EventHub;
  rooms: RoomRegistry;
  agents: AgentManager;
  lead: LeadService;
  terminals: TerminalService;
  logins(): EngineLogin[];
  refreshLogins(): Promise<EngineLogin[]>;
  close(): Promise<void>;
}

export function createApp(opts: {
  dataDir: string;
  engines?: Partial<Record<EngineId, EngineInfo>>;
  /** Starts a pseudo-terminal (node-pty in the app). Without it, terminals can't open. */
  spawnPty?: SpawnPty;
  /** Where terminal output goes (the window). */
  terminalData?: TerminalEvents['data'];
}): App {
  const repos = createRepos(openDatabase(join(opts.dataDir, DB_FILE)));
  // Nothing is live after a restart; agents resume their session on the next message.
  repos.agents.resetStatuses();

  const hub = new EventHub();
  const rooms = new RoomRegistry(repos.rooms);
  const engines: Partial<Record<EngineId, EngineInfo>> = opts.engines ?? { claude: new ClaudeEngine() };
  const loginState = new Map<EngineId, EngineLogin>();

  const agents = new AgentManager({
    repos,
    rooms,
    hub,
    engines,
    loginStatus: (engine): LoginStatus | undefined => loginState.get(engine),
    worktreesDir: join(opts.dataDir, 'worktrees'),
    leadDir: join(opts.dataDir, 'majordomo'),
    concurrency: (engine) => {
      const v = repos.settings.get(`engines.${engine}.concurrency`);
      return typeof v === 'number' && v >= 1 ? v : DEFAULT_CONCURRENCY;
    },
  });

  // The majordomo is always there, and it alone gets the app's tools.
  const lead = new LeadService({ agents, repos, rooms });
  agents.setLeadTools(() => lead.tools());
  agents.ensureLead();

  const terminals: TerminalService = new TerminalService({
    agents,
    engines,
    spawn:
      opts.spawnPty ??
      (() => {
        throw new Error('Terminals aren’t available here.');
      }),
    events: {
      data: (id, data) => opts.terminalData?.(id, data),
      changed: () => hub.publish({ type: 'terminals-changed', terminals: terminals.list() }),
    },
  });

  const logins = () => [...loginState.values()];

  async function refreshLogins(): Promise<EngineLogin[]> {
    await Promise.all(
      Object.values(engines).map(async (engine) => {
        const status = await engine.checkLogin();
        loginState.set(engine.id, {
          engine: engine.id as 'claude',
          displayName: engine.displayName,
          ok: status.ok,
          detail: status.detail,
          checkedAt: Date.now(),
        });
      }),
    );
    hub.publish({ type: 'login-changed', logins: logins() });
    return logins();
  }

  return {
    repos,
    hub,
    rooms,
    agents,
    lead,
    terminals,
    logins,
    refreshLogins,
    async close() {
      terminals.closeAll();
      await agents.shutdown();
      repos.db.close();
    },
  };
}
