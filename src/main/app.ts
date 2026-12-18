// Wires core together for the main process. No Electron window code here, so
// tests and e2e can build the same graph.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentManager } from '../core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../core/db';
import { DevServerService } from '../core/dev/dev-servers';
import { Janitor } from '../core/dev/janitor';
import { systemNode, type NodeFinder } from '../core/dev/node-versions';
import { workerSession } from '../core/dev/worker-tools';
import { AntigravityEngine } from '../core/engines/antigravity/engine';
import { lowIntegrity } from '../core/engines/antigravity/low-integrity';
import { ClaudeEngine } from '../core/engines/claude/engine';
import type { AskModel } from '../core/agents/name-pool';
import type { EngineId, EngineInfo, LoginStatus } from '../core/engines/types';
import { EventHub } from '../core/events/event-hub';
import { LeadService } from '../core/lead/lead-service';
import { RoomMessages } from '../core/lead/room-messages';
import { backfillRoomMessages } from '../core/lead/room-messages-backfill';
import { LinearService, type SecretStore } from '../core/linear/linear-service';
import { keepProjectNames } from '../core/linear/project-names';
import { NeedsYouService, type Notice } from '../core/notify/needs-you';
import { TimeKeeper } from '../core/time/time-keeper';
import { ThreadService } from '../core/threads/thread-service';
import type { ThreadPeers } from '../core/threads/types';
import { realFolder, RoomRegistry } from '../core/rooms/room-registry';
import { SettingsService } from '../core/settings/settings-service';
import { TerminalService, type SpawnPty, type TerminalEvents } from '../core/terminal/terminal-service';
import { sharedScanner, systemProcesses, type ProcessScanner } from '../core/util/processes';
import type { EngineLogin } from '../shared/ipc';
import type { Hold } from '../shared/models';
import { AVAILABLE_ENGINES } from '../shared/agent-events';
import { engineCapKey } from '../shared/settings';
import { OPENED_KEY } from '../core/db/backup';
import { checkFolder, type FolderFacts } from './data-folder';
import { DB_FILE } from './legacy-data';
import { Logins } from './logins';

const CLOSED_MID_TASK = 'The app was closed before this task finished.';

/** What only runs on the app's own data folder: there's none of it on hold. */
export interface Live {
  /** Checks sign-ins, then carries on what the last quit left. */
  carryOn(): Promise<void>;
  /** The computer is going to sleep. */
  suspend(): void;
  /** Records where everything was, so the next start carries on from it, and stops it. */
  stop(): void;
}

export interface App {
  /** The data folder, by its full real path. */
  dataDir: string;
  /** Why the folder is on hold: then `live` is null, and the database can't be written to. */
  hold: Hold | null;
  live: Live | null;
  repos: Repos;
  hub: EventHub;
  rooms: RoomRegistry;
  agents: AgentManager;
  lead: LeadService;
  roomMessages: RoomMessages;
  settings: SettingsService;
  needsYou: NeedsYouService;
  /** Every ask and what's said about it, by thread (ME-224): what Needs-you and the threads show. */
  threads: ThreadService;
  time: TimeKeeper;
  terminals: TerminalService;
  devServers: DevServerService;
  linear: LinearService;
  logins(): EngineLogin[];
  refreshLogins(): Promise<EngineLogin[]>;
  close(): Promise<void>;
}

/**
 * Builds the app on a data folder. On one that isn't its own (data-folder.ts)
 * it comes up on hold: services are there to read from, and goLive(), the only
 * place anything is started, changed or stopped, isn't run.
 */
export function createApp(opts: {
  dataDir: string;
  /** Default: not the installed app, so an unmarked folder that's been used is taken for a copy. */
  folder?: FolderFacts;
  engines?: Partial<Record<EngineId, EngineInfo>>;
  /** Starts a pseudo-terminal (node-pty in the app). Without it, terminals can't open. */
  spawnPty?: SpawnPty;
  /** Shows a notification (Electron's, in the app). */
  notify?: (notice: Notice) => void;
  /** Where terminal output goes (the window). */
  terminalData?: TerminalEvents['data'];
  /** Lists processes and port owners; tests pass a fake. Default: the system's. */
  processes?: ProcessScanner;
  /** Finds Node installs for dev servers; tests pass a fake. */
  node?: NodeFinder;
  /** Keeps the Linear sign-in (encrypted, in the app). Default: in memory only. */
  linearSecrets?: SecretStore;
  /** Opens a page in the person's browser (Linear's sign-in). */
  openBrowser?: (url: string) => Promise<void>;
  /** Linear's MCP server, for a dev build checked against a fake Linear. Default: the real one. */
  linearUrl?: string;
  /** Makes up standby names (NamePool). Default: a small Claude model, when Claude is the real engine. */
  askModel?: AskModel;
}): App {
  // Full real path, so agents' worktrees and the majordomo's folder never use Windows short names.
  mkdirSync(opts.dataDir, { recursive: true });
  const dataDir = realFolder(opts.dataDir);
  const repos = createRepos(openDatabase(join(dataDir, DB_FILE)));
  const hold = checkFolder(repos, dataDir, opts.folder ?? { installed: false, usual: dataDir });
  // Behind the hold's other guards: whatever tried to change a copy would fail instead.
  if (hold) repos.db.pragma('query_only = ON');
  // From now, a backup made before is behind it (backUp). Not on hold: a copy stays as it was.
  else repos.settings.set(OPENED_KEY, Date.now());

  const hub = new EventHub();
  const settings = new SettingsService({ store: repos.settings, hub });
  const rooms = new RoomRegistry(repos.rooms);
  // One scan shared by whoever asks at once (every session stopping at quit, say).
  const processes = sharedScanner(opts.processes ?? systemProcesses);
  const worktreesDir = join(dataDir, 'worktrees');
  // On hold there are none, so no session can start whatever asks for one.
  const engines: Partial<Record<EngineId, EngineInfo>> = hold
    ? {}
    : (opts.engines ?? {
        claude: new ClaudeEngine({ processes }),
        antigravity: new AntigravityEngine({ lowIntegrity: lowIntegrity(join(dataDir, 'antigravity')) }),
      });
  const loginBoard = new Logins({
    engines,
    settings: repos.settings,
    publish: (logins) => hub.publish({ type: 'login-changed', logins }),
  });

  const claude = engines.claude;
  // On the same terms as Claude agents: only once its login is checked and is a subscription.
  const askModel: AskModel | undefined =
    opts.askModel ??
    (claude instanceof ClaudeEngine
      ? (prompt, system, signal) => {
          const login = loginBoard.get('claude');
          if (!login?.ok) {
            return Promise.reject(
              new Error(`Claude isn't ready (${login?.detail ?? 'its sign-in hasn’t been checked yet'})`),
            );
          }
          return claude.quickReply(prompt, system, signal);
        }
      : undefined);
  const agents = new AgentManager({
    repos,
    names: { ask: askModel },
    rooms,
    hub,
    engines,
    loginStatus: (engine): LoginStatus | undefined => loginBoard.get(engine),
    worktreesDir,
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

  // What it needs of the agents is the majordomo's to say (LeadService.threadPeers), made further down.
  let peers: ThreadPeers | undefined;
  const lazyPeers = new Proxy({} as ThreadPeers, {
    get: (_, key: keyof ThreadPeers) => {
      if (!peers) peers = lead.threadPeers();
      return peers[key];
    },
  });
  const threads = new ThreadService({
    threads: repos.threads,
    asks: repos.asks,
    links: repos.threadLinks,
    peers: lazyPeers,
    messages: (ids) => repos.messages.getMany(ids),
  });
  agents.setThreads(threads);
  // The majordomo is always there, and it alone gets the app's tools.
  const needsYou = new NeedsYouService({
    hub,
    agents,
    threads,
    messages: repos.messages,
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
    // Made further down: only called once the window is open.
    clientOf: (roomId) => linear.knownClient(repos.rooms.get(roomId)?.linear ?? null),
    lookedUp: (issueId) => {
      const i = linear.lookedUp(issueId);
      return (
        i && {
          issue: { id: i.id, title: i.title, url: i.url, branch: i.branch ?? undefined },
          project: i.project,
        }
      );
    },
  });
  /** What the app stopped (or couldn't) of an agent's: in its chat, and to the majordomo. */
  function report(agentId: string | null, text: string): void {
    if (agentId && repos.agents.get(agentId)) agents.note(agentId, text);
    lead.tellAbout(agentId, text);
  }
  const devServers = new DevServerService({
    agents: { get: (id) => agents.get(id), list: () => agents.list(), roomOf: (a) => agents.roomOf(a) },
    rooms: {
      list: () => rooms.list(),
      get: (id) => rooms.get(id),
      setDevPort: (id, port) => {
        rooms.setDevPort(id, port);
        hub.publish({ type: 'rooms-changed', rooms: rooms.list() });
      },
    },
    repo: repos.devServers,
    scanner: processes,
    node: opts.node ?? systemNode,
    worktreesDir,
    report,
    changed: () => hub.publish({ type: 'dev-servers-changed', servers: devServers.list() }),
  });
  const janitor = new Janitor({
    scanner: processes,
    worktreesDir,
    agents: () => repos.agents.list({ includeArchived: true }),
    report,
  });
  // A sweep that can't scan stops nothing; what waits on it (an archive, say) goes ahead.
  const sweepNow = () => janitor.sweep().catch((err) => console.error('[estate] sweep failed', err));
  const sweep = () => void sweepNow();
  const lead = new LeadService({
    agents,
    repos,
    rooms,
    time,
    threads: () => threads,
    issueLimit: () => settings.get('rooms.issueLimit'),
    changed: () => roomsChanged(),
    released: () => void needsYou.reviewCrew(true),
    closed: (agentId) => {
      needsYou.reviewCrewOf(agentId, true);
      sweep();
    },
    devServers,
    autoStart: () => settings.get('rooms.autoStartQueued'),
    longRunningChanged: () => hub.publish({ type: 'long-running-changed', work: lead.longRunningWork() }),
    limits: (engine) => loginBoard.get(engine)?.limits ?? [],
    // Made further down: only called once hand-outs start, after setup.
    priority: (issueId) => linear.priority(issueId),
    knownPriority: (issueId) => linear.knownPriority(issueId),
    issueBrief: (issueId) => linear.issueBrief(issueId),
    urgentHelpers: () => settings.get('rooms.urgentHelpers'),
  });
  /**
   * Issues in flight, a queue, or space for one may have changed: the window
   * hears, and the majordomo is told about queued work that could start now.
   */
  function roomsChanged(): void {
    if (agents.isClosing()) return;
    hub.publish({ type: 'room-load-changed', load: lead.roomLoad() });
    // Before asking about what's next: an ask that moved on (the room filled, say) closes first.
    threads.settleMoot();
    // Whatever kept a due paused task waiting (a terminal, an archive, a used-up limit) may have cleared.
    lead.resumePaused();
    lead.announceFreeSlots();
    // A helper's issue may be done or released, or the helper free now.
    lead.retireHelpers();
  }
  agents.setWorkerHooks({
    session: (agent) => workerSession(devServers, agent, () => agents.roomOf(agent)),
    leftovers: report,
    aroundBranch: (agentId, fn) => devServers.around(agentId, fn),
    releaseWorktree: async (agentId, path) => {
      // Its processes there go; without a path, its own worktree goes, and all of them with it.
      await (path ? devServers.stopIn(agentId, path) : devServers.stop(agentId));
      await sweepNow();
    },
    roomRemoved: async (roomId) => {
      await devServers.stopRoom(roomId);
      await sweepNow();
    },
    ended: sweep,
  });
  agents.setLeadTools(() => lead.tools());
  agents.setLeadBriefing(() => lead.briefing());
  agents.setLeadStopCheck((lastText) => lead.stopCheck(lastText));

  /** Everything that starting the app runs, changes or stops, in order. */
  function goLive(): Live {
    // Started once the window is open (carryOn), like the rest of the background work.
    let stopProjectNames = (): void => undefined;
    // Tasks the majordomo handed out before a quit can't still be running.
    // Only left running by a crash: a normal quit closes them.
    repos.delegations.finishAllRunning('cancelled', CLOSED_MID_TASK);
    // Nothing is live after a restart; agents resume their session on the next message.
    agents.recover();
    hub.subscribe((e) => {
      if (e.type !== 'settings-changed') return;
      for (const engine of AVAILABLE_ENGINES) if (e.key === engineCapKey(engine)) agents.capChanged(engine);
    });
    needsYou.start();
    time.start();
    hub.subscribe((e) => {
      // A limit (or whether urgent work may bring in a helper), a room, an agent (archived, say), an engine's sign-in (checked after startup) or a terminal (its agent can't take work while open) changed.
      if (
        (e.type === 'settings-changed' &&
          (e.key === 'rooms.issueLimit' || e.key === 'rooms.urgentHelpers')) ||
        e.type === 'rooms-changed' ||
        e.type === 'agents-changed' ||
        e.type === 'login-changed' ||
        e.type === 'terminals-changed'
      )
        roomsChanged();
      if (e.type === 'settings-changed' && e.key === 'rooms.autoStartQueued') lead.autoStartChanged();
    });
    // Left by a crash, or by sessions that ended while the app was closed: stopped now, and said.
    void devServers
      .cleanUpAfterCrash()
      .catch((err) => console.error('[estate] dev server cleanup failed', err))
      .then(sweep);
    agents.ensureLead();
    // Standby names are made on Claude's login: filled once it's ready, and at once whenever it becomes ready again.
    let claudeReady = false;
    hub.subscribe((e) => {
      if (e.type !== 'login-changed') return;
      const ready = loginBoard.get('claude')?.ok === true;
      if (ready && !claudeReady) agents.warmNames();
      claudeReady = ready;
    });
    // Queued work survives a restart: tell the majordomo about any that could start now.
    roomsChanged();
    void needsYou.watchLead({
      rooms: () => rooms.list(),
      spare: (id) => lead.spareIn(id),
      hears: (id) => lead.hears(id),
    });
    // Older replies get the room their turn was about, once (ME-138).
    // A failure leaves the stored data as it was (one transaction), and tries again next start.
    try {
      backfillRoomMessages(repos);
    } catch (err) {
      console.error('[estate] giving older replies their rooms failed', err);
    }

    return {
      async carryOn() {
        try {
          await loginBoard.refreshAll();
        } catch (err) {
          console.error('[estate] login check failed', err);
        }
        // Once logins are known the majordomo can start: hand it what didn't reach it before the last quit.
        lead.resendLost();
        // Once sign-ins and limits are known: a task paused before the quit carries on now, or when due.
        lead.start();
        time.resendUnsent();
        stopProjectNames = keepProjectNames({
          signedIn: () => linear.status().state === 'signed-in',
          due: (before) =>
            repos.issueTime.projectsDue(
              time.pickable().map((p) => p.issue.id),
              before,
            ),
          fetch: (ids) => linear.fetchProjects(ids),
        });
      },
      suspend: () => time.suspend(),
      stop() {
        // First, so a turn ending from here on carries no paused task on: they stay
        // paused and carry on after the next start (resumePaused).
        lead.stop();
        stopProjectNames();
        // With their real end time, so the time worked is logged on the next start.
        repos.delegations.finishAllRunning('cancelled', CLOSED_MID_TASK);
        // Before the sessions stop: agents at work count up to now.
        time.close();
        terminals.closeAll();
        // First, and at once: a server left running would hold its port and lock its worktree.
        devServers.stopAll();
        needsYou.close();
      },
    };
  }
  // Before rooms' latest messages are read (RoomMessages), as it may change them.
  const live = hold ? null : goLive();

  const roomMessages = new RoomMessages({
    repos,
    hub,
    lead: () => agents.lead(),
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

  let linearSecret: string | null = null;
  const linear = new LinearService({
    // A copy's sign-in is the original's, so on hold it isn't used.
    secrets: (!hold && opts.linearSecrets) || {
      read: () => linearSecret,
      write: (v) => {
        linearSecret = v;
      },
    },
    openBrowser:
      opts.openBrowser ??
      (() => Promise.reject(new Error('Signing in to Linear needs a browser, which isn’t available here.'))),
    changed: (state) => hub.publish({ type: 'linear-changed', linear: state }),
    serverUrl: opts.linearUrl,
    // Only of issues the app keeps: a project is for their client's code.
    projects: (list, at) => {
      if (!hold) repos.issueTime.setProjects(list, at);
    },
  });

  agents.onUsage((engine, usage) => loginBoard.reported(engine, usage));
  agents.onTurnEnd((agentId) => {
    const engine = repos.agents.get(agentId)?.engine;
    if (engine) loginBoard.turnEnded(engine);
  });

  return {
    dataDir,
    hold,
    live,
    repos,
    hub,
    rooms,
    agents,
    lead,
    roomMessages,
    settings,
    needsYou,
    threads,
    time,
    terminals,
    devServers,
    linear,
    logins: () => loginBoard.list(),
    refreshLogins: () => loginBoard.refreshAll(),
    async close() {
      live?.stop();
      roomMessages.close();
      await linear.close();
      if (live) await agents.shutdown();
      repos.db.close();
    },
  };
}
