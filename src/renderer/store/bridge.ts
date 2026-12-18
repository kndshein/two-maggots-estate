// Feeds main's events into the stores. Called once at startup.

import type { AppEvent } from '../../shared/ipc';
import { estate } from '../estate';
import { useAgents } from './agents';
import { attempt, useAppState } from './app';
import { useChat } from './chat';
import { useRooms } from './rooms';
import { useSettings } from './settings';
import { useThreads } from './threads';
import { useView } from './view';

export function handleEvent(e: AppEvent): void {
  switch (e.type) {
    case 'rooms-changed':
      useRooms.getState().setRooms(e.rooms);
      break;
    case 'room-load-changed':
      useRooms.getState().setLoad(e.load);
      break;
    case 'room-messages-changed':
      useRooms.getState().setMessages(e.messages);
      break;
    case 'agents-changed':
      useAgents.getState().setAgents(e.agents);
      break;
    case 'settings-changed':
      useSettings.getState().setSettings(e.settings);
      break;
    case 'login-changed':
      useAppState.getState().setLogins(e.logins);
      break;
    case 'linear-changed':
      useAppState.getState().setLinear(e.linear);
      break;
    case 'time-changed':
      timeChanged = true;
      useAppState.getState().setIssueTimes(e.issues);
      useAppState.getState().setUat(e.uat);
      useAppState.getState().setAway(e.away);
      useAppState.getState().setOwn(e.own);
      break;
    case 'terminals-changed':
      useAppState.getState().setTerminals(e.terminals);
      break;
    case 'dev-servers-changed':
      useAppState.getState().setDevServers(e.servers);
      break;
    case 'long-running-changed':
      useAppState.getState().setLongRunning(e.work);
      break;
    case 'threads-changed': {
      threadsChanged = true;
      useThreads.getState().set(e.threads, e.waiting);
      // The history showing is kept fresh, loaded again only when it changed; the rest load again as they're opened.
      const { panel, threadId } = useView.getState();
      if (panel === 'thread' && threadId && (!e.changed || e.changed.includes(threadId)))
        void attempt(() => useThreads.getState().load(threadId));
      retryLinks();
      break;
    }
    case 'thread-links-changed':
      for (const l of e.links) linksChanged.add(l.messageId);
      useChat.getState().setThreading(e.links);
      retryLinks();
      break;
    case 'show-thread':
      useView.getState().showThread(e.threadId);
      break;
    case 'update-status':
      useAppState.getState().setUpdate(e.status);
      break;
    case 'show-needs-you':
      useView.getState().show('needs-you');
      break;
    case 'open-agent':
      // A notification can point at an agent that has since been archived: ignore it.
      if (useAgents.getState().agents.some((a) => a.id === e.agentId)) useAgents.getState().select(e.agentId);
      break;
    case 'message':
      useChat.getState().upsertMessage(e.message);
      break;
    case 'queue-changed':
      useChat.getState().setQueued(e.agentId, e.queued);
      break;
    case 'permission-resolved':
      useChat.getState().removePermission(e.agentId, e.requestId);
      break;
    case 'agent-event': {
      const ev = e.event;
      if (ev.kind === 'status') useAgents.getState().setStatus(e.agentId, ev.status);
      else if (ev.kind === 'permission_request') {
        const { kind: _kind, ...request } = ev;
        useChat.getState().addPermission(e.agentId, request);
      }
      break;
    }
  }
}

/** A time change came in while connecting: it's newer than the snapshot being loaded. */
let timeChanged = false;
/** The same for the threads. */
let threadsChanged = false;

/** Subscribes to main's events and loads the initial state. Returns the unsubscribe. */
export function connect(): () => void {
  timeChanged = false;
  threadsChanged = false;
  stopLoads();
  const off = estate.onEvent(handleEvent);
  // On its own, so the bar that says so shows whatever the rest does. It never changes while the app runs.
  void attempt(async () => useAppState.getState().setHold(await estate.invoke('hold.status', {})));
  // Tried again while it fails: the agents in it are what an ask's form waits on to show.
  loadAtStart(async () => {
    const [
      rooms,
      load,
      agents,
      logins,
      terminals,
      devServers,
      longRunning,
      issueTimes,
      uat,
      away,
      own,
      update,
    ] = await Promise.all([
      estate.invoke('rooms.list', {}),
      estate.invoke('rooms.load', {}),
      estate.invoke('agents.list', {}),
      estate.invoke('engines.loginStatus', {}),
      estate.invoke('terminal.list', {}),
      estate.invoke('devServers.list', {}),
      estate.invoke('agents.longRunning', {}),
      estate.invoke('time.list', {}),
      estate.invoke('time.uat', {}),
      estate.invoke('time.away', {}),
      estate.invoke('time.own', {}),
      estate.invoke('updates.status', {}),
    ]);
    return () => {
      // A change may have come in first: keep the newer.
      if (!useAppState.getState().update) useAppState.getState().setUpdate(update);
      if (!timeChanged) {
        useAppState.getState().setIssueTimes(issueTimes);
        useAppState.getState().setUat(uat);
        useAppState.getState().setAway(away);
        useAppState.getState().setOwn(own);
      }
      useAppState.getState().setTerminals(terminals);
      useAppState.getState().setDevServers(devServers);
      useAppState.getState().setLongRunning(longRunning);
      useRooms.getState().setRooms(rooms);
      useRooms.getState().setLoad(load);
      useAgents.getState().setAgents(agents);
      if (logins.length > 0) useAppState.getState().setLogins(logins);
    };
  });
  void attempt(async () => {
    const linear = await estate.invoke('linear.status', {});
    if (!useAppState.getState().linear) useAppState.getState().setLinear(linear);
  });
  // On its own, so the rest shows if the threads fail to load. Any change from main carries them all.
  loadAtStart(
    async () => {
      const [threads, waiting] = await Promise.all([
        estate.invoke('threads.list', {}),
        estate.invoke('threads.waiting', {}),
      ]);
      return () => useThreads.getState().set(threads, waiting);
    },
    () => threadsChanged,
  );
  // On its own: it reads the majordomo's whole transcript, and the rest needn't wait on it.
  void attempt(async () => {
    const messages = await estate.invoke('rooms.messages', {});
    if (!useRooms.getState().messages) useRooms.getState().setMessages(messages);
  });
  // On its own, so Settings and the do-not-disturb note don't wait on (or fail with) the rest.
  void attempt(async () => {
    const settings = await estate.invoke('settings.list', {});
    // A change may have come in first: keep the newer.
    if (!useSettings.getState().settings) useSettings.getState().setSettings(settings);
  });
  return () => {
    off();
    stopLoads();
  };
}

export async function loadTranscript(agentId: string): Promise<void> {
  if (useChat.getState().loaded[agentId]) return;
  const messages = await attempt(() => estate.invoke('agents.messages', { id: agentId }));
  if (!messages) return;
  useChat.getState().setTranscript(agentId, messages);
  // The majordomo's chat groups by thread: where its messages sit, on its own so the chat shows if it fails.
  if (useAgents.getState().agents.find((a) => a.id === agentId)?.role !== 'lead') return;
  linksWanted = messages.map((m) => m.id);
  linksTries = 0;
  await loadLinks();
}

/** The most messages threads.links takes at once (its request's limit). */
const THREAD_LINKS_MAX = 5_000;
/**
 * Tries at a load before it says it failed. Then threads' links wait for the
 * next change to try again; a startup load keeps trying, at the longest wait.
 */
const LOAD_TRIES = 4;
/** The wait before the first retry, doubled for each after. */
const LOAD_RETRY_MS = 1_000;

/**
 * After a load's failed try: schedules the next, saying it failed once it's
 * had its tries. Then only one that's to keep trying (`always`) is scheduled.
 */
function retryLater(
  tries: number,
  again: () => void,
  err: unknown,
  always = false,
): ReturnType<typeof setTimeout> | undefined {
  if (tries === LOAD_TRIES)
    useAppState.getState().showError(err instanceof Error ? err.message : String(err));
  if (tries >= LOAD_TRIES && !always) return undefined;
  return setTimeout(again, LOAD_RETRY_MS * 2 ** (Math.min(tries, LOAD_TRIES) - 1));
}

/** Counts connects and disconnects: a startup load from an earlier one is dropped. */
let connection = 0;
const loadRetries = new Set<ReturnType<typeof setTimeout>>();

/** Drops the startup loads under way and their retries. */
function stopLoads(): void {
  connection += 1;
  for (const t of loadRetries) clearTimeout(t);
  loadRetries.clear();
}

/**
 * A load at startup, tried again after a wait for as long as it fails: with
 * nothing to change what it brings, it'd stay empty till the next restart. `load` fetches
 * and returns what puts it in the stores, done only while it's still this
 * connect's and not `stale` (a change from main brought newer).
 */
function loadAtStart(load: () => Promise<() => void>, stale: () => boolean = () => false, tries = 1): void {
  const ours = connection;
  const current = () => ours === connection && !stale();
  load().then(
    (apply) => {
      if (current()) void attempt(async () => apply());
    },
    (err: unknown) => {
      if (!current()) return;
      const t = retryLater(
        tries,
        () => {
          loadRetries.delete(t!);
          if (current()) loadAtStart(load, stale, tries + 1);
        },
        err,
        true,
      );
      if (t) loadRetries.add(t);
    },
  );
}

/** The majordomo's messages whose links are still to load, oldest first. */
let linksWanted: string[] = [];
let linksTries = 0;
let linksLoading = false;
let linksRetry: ReturnType<typeof setTimeout> | undefined;
/** The messages whose thread links changed since the links last started loading. */
const linksChanged = new Set<string>();

/**
 * Loads the links of the messages still wanted, the newest first (they're drawn
 * first), as many at a time as threads.links takes. A failure tries again after
 * a wait, a few times, and then on the next change from main; only the last
 * try says it failed.
 */
async function loadLinks(): Promise<void> {
  if (linksLoading || !linksWanted.length) return;
  linksLoading = true;
  clearTimeout(linksRetry);
  linksChanged.clear();
  try {
    while (linksWanted.length) {
      const ids = linksWanted.slice(-THREAD_LINKS_MAX);
      const links = await estate.invoke('threads.links', { ids });
      // A change that came in meanwhile is newer, a message's links all gone too (which threading no longer holds).
      useChat.getState().setThreading(links.filter((l) => !linksChanged.has(l.messageId)));
      const done = new Set(ids);
      linksWanted = linksWanted.filter((id) => !done.has(id));
    }
    linksTries = 0;
  } catch (err) {
    linksTries += 1;
    linksRetry = retryLater(linksTries, () => void loadLinks(), err);
  } finally {
    linksLoading = false;
  }
}

/** A change from main: links that gave up loading get another round of tries. */
function retryLinks(): void {
  if (linksLoading || linksTries < LOAD_TRIES) return;
  linksTries = 0;
  void loadLinks();
}
