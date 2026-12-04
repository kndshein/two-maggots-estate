// Wires core together for the main process. No Electron window code here, so
// tests and e2e can build the same graph.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentManager, DEFAULT_CONCURRENCY } from '../core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../core/db';
import { AntigravityEngine } from '../core/engines/antigravity/engine';
import { ClaudeEngine } from '../core/engines/claude/engine';
import type { EngineId, EngineInfo, LoginStatus } from '../core/engines/types';
import { EventHub } from '../core/events/event-hub';
import { LeadService } from '../core/lead/lead-service';
import { NeedsYouService, type Notice } from '../core/notify/needs-you';
import { realFolder, RoomRegistry } from '../core/rooms/room-registry';
import { TerminalService, type SpawnPty, type TerminalEvents } from '../core/terminal/terminal-service';
import type { EngineLogin } from '../shared/ipc';
import { DB_FILE } from './legacy-data';

export interface App {
  repos: Repos;
  hub: EventHub;
  rooms: RoomRegistry;
  agents: AgentManager;
  lead: LeadService;
  needsYou: NeedsYouService;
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
  /** Shows a notification (Electron's, in the app). */
  notify?: (notice: Notice) => void;
  /** Where terminal output goes (the window). */
  terminalData?: TerminalEvents['data'];
}): App {
  // Full real path, so agents' worktrees and the majordomo's folder never use Windows short names.
  mkdirSync(opts.dataDir, { recursive: true });
  const dataDir = realFolder(opts.dataDir);
  const repos = createRepos(openDatabase(join(dataDir, DB_FILE)));
  // Nothing is live after a restart; agents resume their session on the next message.
  repos.agents.resetStatuses();
  // Tasks the majordomo handed out before a quit can't still be running.
  repos.delegations.finishAllRunning('cancelled', 'The app was closed before this task finished.');

  const hub = new EventHub();
  const rooms = new RoomRegistry(repos.rooms);
  const engines: Partial<Record<EngineId, EngineInfo>> = opts.engines ?? {
    claude: new ClaudeEngine(),
    antigravity: new AntigravityEngine(),
  };
  const loginState = new Map<EngineId, EngineLogin>();

  const agents = new AgentManager({
    repos,
    rooms,
    hub,
    engines,
    loginStatus: (engine): LoginStatus | undefined => loginState.get(engine),
    worktreesDir: join(dataDir, 'worktrees'),
    leadDir: join(dataDir, 'majordomo'),
    concurrency: (engine) => {
      const v = repos.settings.get(`engines.${engine}.concurrency`);
      return typeof v === 'number' && v >= 1 ? v : DEFAULT_CONCURRENCY;
    },
  });

  // The majordomo is always there, and it alone gets the app's tools.
  const needsYou = new NeedsYouService({ repos, hub, agents, notify: (n) => opts.notify?.(n) });
  const lead = new LeadService({ agents, repos, rooms, ask: (id, q, o) => needsYou.ask(id, q, o) });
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
          engine: engine.id,
          displayName: engine.displayName,
          ok: status.ok,
          detail: status.detail,
          checkedAt: Date.now(),
        });
        // Each as it comes: one slow check (agy usage goes online) doesn't hold up the rest.
        hub.publish({ type: 'login-changed', logins: logins() });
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
    needsYou,
    terminals,
    logins,
    refreshLogins,
    async close() {
      terminals.closeAll();
      needsYou.close();
      await agents.shutdown();
      repos.db.close();
    },
  };
}
