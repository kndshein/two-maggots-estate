// Wires core together for the main process. No Electron window code here, so
// tests and e2e can build the same graph.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentManager } from '../core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../core/db';
import { AntigravityEngine } from '../core/engines/antigravity/engine';
import { ClaudeEngine } from '../core/engines/claude/engine';
import type { EngineId, EngineInfo, LoginStatus } from '../core/engines/types';
import { EventHub } from '../core/events/event-hub';
import { LeadService } from '../core/lead/lead-service';
import { NeedsYouService, type Notice } from '../core/notify/needs-you';
import { TimeKeeper } from '../core/time/time-keeper';
import { realFolder, RoomRegistry } from '../core/rooms/room-registry';
import { SettingsService } from '../core/settings/settings-service';
import { TerminalService, type SpawnPty, type TerminalEvents } from '../core/terminal/terminal-service';
import type { EngineLogin } from '../shared/ipc';
import { AVAILABLE_ENGINES } from '../shared/agent-events';
import { engineCapKey } from '../shared/settings';
import { DB_FILE } from './legacy-data';
import { Logins } from './logins';

const CLOSED_MID_TASK = 'The app was closed before this task finished.';

export interface App {
  repos: Repos;
  hub: EventHub;
  rooms: RoomRegistry;
  agents: AgentManager;
  lead: LeadService;
  settings: SettingsService;
  needsYou: NeedsYouService;
  time: TimeKeeper;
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
  // Only left running by a crash: a normal quit closes them.
  repos.delegations.finishAllRunning('cancelled', CLOSED_MID_TASK);

  const hub = new EventHub();
  const settings = new SettingsService({ store: repos.settings, hub });
  const rooms = new RoomRegistry(repos.rooms);
  const engines: Partial<Record<EngineId, EngineInfo>> = opts.engines ?? {
    claude: new ClaudeEngine(),
    antigravity: new AntigravityEngine(),
  };
  const loginBoard = new Logins({
    engines,
    settings: repos.settings,
    publish: (logins) => hub.publish({ type: 'login-changed', logins }),
  });

  const agents = new AgentManager({
    repos,
    rooms,
    hub,
    engines,
    loginStatus: (engine): LoginStatus | undefined => loginBoard.get(engine),
    worktreesDir: join(dataDir, 'worktrees'),
    leadDir: join(dataDir, 'majordomo'),
    cap: (engine) => settings.engineCap(engine),
    newAgentMode: () => settings.get('agents.permissionMode'),
    leadConfig: () => {
      const model = settings.get('majordomo.model');
      const effort = settings.get('majordomo.effort');
      return {
        ...(model === 'default' ? {} : { model }),
        ...(effort === 'default' ? {} : { effort }),
      };
    },
  });
  hub.subscribe((e) => {
    if (e.type !== 'settings-changed') return;
    for (const engine of AVAILABLE_ENGINES) if (e.key === engineCapKey(engine)) agents.capChanged(engine);
  });

  // The majordomo is always there, and it alone gets the app's tools.
  const needsYou = new NeedsYouService({
    repos,
    hub,
    agents,
    notify: (n) => opts.notify?.(n),
    dnd: () => settings.get('notify.dnd'),
  });
  const time = new TimeKeeper({
    repos,
    agents,
    hub,
    // It's no longer in flight: its room may have space, and agents to spare.
    onDone: () => {
      roomsChanged();
      void needsYou.reviewCrew(true);
    },
  });
  const lead = new LeadService({
    agents,
    repos,
    rooms,
    time,
    ask: (id, q, o) => needsYou.ask(id, q, o),
    plansComing: (id, task) => needsYou.plansComing(id, task),
    issueLimit: () => settings.get('rooms.issueLimit'),
    changed: () => roomsChanged(),
    released: () => void needsYou.reviewCrew(true),
    closed: (agentId) => needsYou.reviewCrewOf(agentId, true),
    autoStart: () => settings.get('rooms.autoStartQueued'),
  });
  /**
   * Issues in flight, a queue, or space for one may have changed: the window
   * hears, and the majordomo is told about queued work that could start now.
   */
  function roomsChanged(): void {
    if (agents.isClosing()) return;
    hub.publish({ type: 'room-load-changed', load: lead.roomLoad() });
    lead.announceFreeSlots();
  }
  hub.subscribe((e) => {
    // A limit, a room, an agent (archived, say), an engine's sign-in (checked after startup) or a terminal (its agent can't take work while open) changed.
    if (
      (e.type === 'settings-changed' && e.key === 'rooms.issueLimit') ||
      e.type === 'rooms-changed' ||
      e.type === 'agents-changed' ||
      e.type === 'login-changed' ||
      e.type === 'terminals-changed'
    )
      roomsChanged();
    if (e.type === 'settings-changed' && e.key === 'rooms.autoStartQueued') lead.autoStartChanged();
  });
  agents.setLeadTools(() => lead.tools());
  agents.setLeadBriefing(() => lead.briefing());
  agents.ensureLead();
  // Queued work survives a restart: tell the majordomo about any that could start now.
  roomsChanged();
  void needsYou.watchLead({
    rooms: () => rooms.list(),
    spare: (id) => lead.spareIn(id),
    hears: (id) => lead.hears(id),
  });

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

  agents.onUsage((engine, usage) => loginBoard.reported(engine, usage));
  agents.onTurnEnd((agentId) => {
    const engine = repos.agents.get(agentId)?.engine;
    if (engine) loginBoard.turnEnded(engine);
  });

  return {
    repos,
    hub,
    rooms,
    agents,
    lead,
    settings,
    needsYou,
    time,
    terminals,
    logins: () => loginBoard.list(),
    refreshLogins: () => loginBoard.refreshAll(),
    async close() {
      // With their real end time, so the time worked is logged on the next start.
      repos.delegations.finishAllRunning('cancelled', CLOSED_MID_TASK);
      // Before the sessions stop: agents at work count up to now.
      time.close();
      terminals.closeAll();
      needsYou.close();
      await agents.shutdown();
      repos.db.close();
    },
  };
}
