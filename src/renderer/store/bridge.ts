// Feeds main's events into the stores. Called once at startup.

import type { AppEvent } from '../../shared/ipc';
import { estate } from '../estate';
import { useAgents } from './agents';
import { attempt, useAppState } from './app';
import { useChat } from './chat';
import { useNeedsYou } from './needs-you';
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
    case 'needs-you-changed':
      useNeedsYou.getState().setItems(e.items);
      break;
    case 'threads-changed': {
      threadsChanged = true;
      useThreads.getState().set(e.threads, e.waiting);
      // The history showing is kept fresh; the rest load again as they're opened.
      const { panel, threadId } = useView.getState();
      if (panel === 'thread' && threadId) void attempt(() => useThreads.getState().load(threadId));
      break;
    }
    case 'thread-links-changed':
      for (const l of e.links) linksChanged.add(l.messageId);
      useChat.getState().setThreading(e.links);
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
  const off = estate.onEvent(handleEvent);
  // On its own, so the bar that says so shows whatever the rest does. It never changes while the app runs.
  void attempt(async () => useAppState.getState().setHold(await estate.invoke('hold.status', {})));
  void attempt(async () => {
    const [
      rooms,
      load,
      agents,
      logins,
      terminals,
      devServers,
      longRunning,
      needsYou,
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
      estate.invoke('needsYou.list', {}),
      estate.invoke('time.list', {}),
      estate.invoke('time.uat', {}),
      estate.invoke('time.away', {}),
      estate.invoke('time.own', {}),
      estate.invoke('updates.status', {}),
    ]);
    // A change may have come in first: keep the newer.
    if (!useAppState.getState().update) useAppState.getState().setUpdate(update);
    if (!timeChanged) {
      useAppState.getState().setIssueTimes(issueTimes);
      useAppState.getState().setUat(uat);
      useAppState.getState().setAway(away);
      useAppState.getState().setOwn(own);
    }
    useNeedsYou.getState().setItems(needsYou);
    useAppState.getState().setTerminals(terminals);
    useAppState.getState().setDevServers(devServers);
    useAppState.getState().setLongRunning(longRunning);
    useRooms.getState().setRooms(rooms);
    useRooms.getState().setLoad(load);
    useAgents.getState().setAgents(agents);
    if (logins.length > 0) useAppState.getState().setLogins(logins);
  });
  void attempt(async () => {
    const linear = await estate.invoke('linear.status', {});
    if (!useAppState.getState().linear) useAppState.getState().setLinear(linear);
  });
  // On its own, so the rest shows if the threads fail to load.
  void attempt(async () => {
    const [threads, waiting] = await Promise.all([
      estate.invoke('threads.list', {}),
      estate.invoke('threads.waiting', {}),
    ]);
    if (!threadsChanged) useThreads.getState().set(threads, waiting);
  });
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
  return off;
}

export async function loadTranscript(agentId: string): Promise<void> {
  if (useChat.getState().loaded[agentId]) return;
  const messages = await attempt(() => estate.invoke('agents.messages', { id: agentId }));
  if (!messages) return;
  useChat.getState().setTranscript(agentId, messages);
  // The majordomo's chat groups by thread: where its messages sit, on its own so the chat shows if it fails.
  if (useAgents.getState().agents.find((a) => a.id === agentId)?.role !== 'lead') return;
  const ids = messages.slice(-THREAD_LINKS_MAX).map((m) => m.id);
  linksChanged.clear();
  const links = await attempt(() => estate.invoke('threads.links', { ids }));
  // A change that came in meanwhile is newer, a message's links all gone too (which threading no longer holds).
  if (links) useChat.getState().setThreading(links.filter((l) => !linksChanged.has(l.messageId)));
}

/** The most messages threads.links takes (its request's limit): the newest are what's drawn first. */
const THREAD_LINKS_MAX = 5_000;
/** The messages whose thread links changed since the majordomo's transcript started loading them. */
const linksChanged = new Set<string>();
