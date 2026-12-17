// IPC wiring: one invoke channel, every input validated with zod before it
// reaches core. Errors come back as readable messages, never stack traces.

import { app as electron, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { INVOKE_CHANNEL } from '../shared/channels';
import { schemas, type Channel, type IpcResult, type Outputs } from '../shared/ipc';
import type { EngineId, PermissionMode } from '../shared/agent-events';
import { agentWorktrees, type Panel, type RoomDevConfig } from '../shared/models';
import type { LinearSource } from '../shared/linear';
import { midnight } from '../shared/days';
import { setBadge } from './notifier';
import { checkForUpdate, restartToUpdate, updateStatus } from './updates';
import { editorsFound, openInEditor, openInExplorer } from './open-room';
import type { App } from './app';
import { useAsOwn } from './data-folder';
import { throughHold } from './hold';

// The app has one window.
const appWindow = () => BrowserWindow.getAllWindows()[0];

type Handlers = { [C in Channel]: (input: never) => Outputs[C] | Promise<Outputs[C]> };

function handlers(app: App): Handlers {
  const { agents, rooms, hub, repos, threads } = app;
  const openAsk = (id: string) => {
    const ask = threads.openAsks().find((a) => a.id === id);
    if (!ask) throw new Error('That has been answered already.');
    return ask;
  };
  const roomOf = (id: string) => {
    const room = rooms.get(id);
    if (!room) throw new Error('That room no longer exists.');
    return room;
  };
  /** The issue queued work is for, if any: what the person does with it counts their time there. */
  const queuedIssue = (id: string) => repos.workQueue.get(id)?.args.issue?.id;
  /** Whose permission prompt or questions these are. */
  const askedBy = (requestId: string) =>
    agents.openPermissions().find((p) => p.requestId === requestId)?.agentId;
  const publishRooms = () => hub.publish({ type: 'rooms-changed', rooms: rooms.list() });

  const h = {
    'hold.status': () => app.hold,
    'hold.use': () => {
      if (!app.hold?.canUse) throw new Error('This data folder can’t be made your real one here.');
      useAsOwn(repos, app.dataDir);
      // Into a waiting update at once, if there's one. Either way, closing first as any quit does.
      if (updateStatus().state === 'ready') return restartToUpdate();
      electron.relaunch();
      electron.quit();
    },
    'rooms.list': () => rooms.list(),
    'rooms.create': (input: {
      kind: 'repo' | 'workspace';
      path: string;
      name?: string;
      repos?: string[];
    }) => {
      const room = input.kind === 'repo' ? rooms.createRepoRoom(input) : rooms.createWorkspaceRoom(input);
      publishRooms();
      return room;
    },
    'rooms.update': (input: {
      id: string;
      name?: string;
      repos?: string[];
      issueLimit?: number | null;
      dev?: Partial<RoomDevConfig>;
      linear?: LinearSource | null;
    }) => {
      const room = rooms.update(input.id, input);
      publishRooms();
      return room;
    },
    'rooms.remove': async (input: { id: string }) => {
      await agents.removeRoom(input.id);
      publishRooms();
    },
    'rooms.open': (input: { id: string; where: 'explorer' | 'editor' }) => {
      const room = roomOf(input.id);
      return input.where === 'explorer'
        ? openInExplorer(room.path)
        : openInEditor(app.settings.get('rooms.editor'), room.path);
    },
    'rooms.load': () => app.lead.roomLoad(),
    'rooms.messages': () => app.roomMessages.list(),
    'linear.status': () => app.linear.status(),
    'linear.signIn': () => app.linear.signIn(),
    'linear.signOut': () => app.linear.signOut(),
    'linear.sources': () => app.linear.listSources(),
    'linear.roomIssues': (input: { roomId: string; refresh?: boolean }) =>
      app.linear.roomIssues(roomOf(input.roomId).linear, input.refresh),
    'linear.prs': (input: { roomId: string }) => {
      roomOf(input.roomId);
      return app.linear.prLinks(
        repos.delegations.issuesInFlight(input.roomId).flatMap((f) => {
          if (!f.issue) return [];
          const worker = agents.get(f.workerAgentId);
          // The issue's own branch, where its work goes; the agent's may be another issue's by now.
          const branch = f.issue.branch ?? worker?.branch ?? null;
          return [{ issueId: f.issue.id, branch, cwds: worker ? agentWorktrees(worker) : [] }];
        }),
      );
    },
    'linear.search': (input: { query: string }) => app.linear.searchIssues(input.query),
    'rooms.planIssue': async (input: { roomId: string; issueId: string; title: string }) => {
      const room = roomOf(input.roomId);
      const lead = agents.lead();
      if (!lead) throw new Error('There is no majordomo to ask.');
      const title = input.title.trim() ? ` “${input.title.trim()}”` : '';
      await agents.send(lead.id, `Plan ${input.issueId}${title} in ${room.name}.`);
    },
    'queue.start': async (input: { id: string; anyway?: boolean }) => {
      const issue = queuedIssue(input.id);
      await app.lead.startQueued(input.id, { by: 'person', anyway: input.anyway });
      app.time.respondTo([issue], { rework: true });
    },
    'queue.drop': (input: { id: string }) => {
      const issue = queuedIssue(input.id);
      app.lead.dropQueued(input.id, 'person');
      app.time.respondTo([issue]);
    },
    'queue.move': (input: { id: string; by: -1 | 1 }) => {
      app.time.respondTo([app.lead.moveQueued(input.id, input.by).args.issue?.id]);
    },
    'issues.release': (input: { issueId: string } | { delegationId: string }) => {
      app.lead.release(input, 'person');
      app.time.respondTo([
        'issueId' in input ? input.issueId : repos.delegations.get(input.delegationId)?.issue?.id,
      ]);
    },
    'agents.list': () => agents.list(),
    'agents.create': (input: { roomId: string; name: string; model?: string; engine?: EngineId }) =>
      agents.create(input),
    'agents.messages': (input: { id: string }) => agents.messages(input.id),
    'agents.send': (input: { id: string; text: string; now?: boolean }) =>
      agents.send(input.id, input.text, { now: input.now }),
    'agents.queued': (input: { id: string }) => agents.queued(input.id),
    'agents.issue': (input: { id: string }) =>
      repos.delegations.list({ workerAgentId: input.id })[0]?.issue ?? null,
    'agents.unqueue': (input: { id: string; queuedId: string }) => agents.unqueue(input.id, input.queuedId),
    'agents.interrupt': (input: { id: string }) => agents.interrupt(input.id),
    'agents.releaseTasks': (input: { id: string }) => {
      const said = app.lead.releaseTasks(input.id, 'person');
      app.time.respondToAgent(input.id);
      return said;
    },
    'agents.resumeTask': (input: { id: string }) => {
      const said = app.lead.resumeTaskOf(input.id);
      app.time.respondToAgent(input.id);
      return said;
    },
    'agents.stop': (input: { id: string }) => agents.stop(input.id),
    'agents.stopBackground': async (input: { id: string }) => {
      await agents.stopBackground(input.id);
    },
    'agents.longRunning': () => app.lead.longRunningWork(),
    'agents.freshSession': (input: { id: string }) => agents.freshLeadSession(input.id),
    'agents.resume': (input: { id: string }) => agents.resume(input.id),
    'agents.archive': (input: { id: string; discardChanges?: boolean }) =>
      agents.archive(input.id, { discardChanges: input.discardChanges }),
    'agents.uncommitted': (input: { id: string }) => agents.uncommitted(input.id),
    'agents.setPermissionMode': (input: { id: string; mode: PermissionMode }) =>
      agents.setPermissionMode(input.id, input.mode),
    'threads.list': () => threads.summaries(),
    // None for a thread that's gone (its room removed): the window closes it, as there's nothing to show.
    'threads.history': (input: { id: string }) => (threads.get(input.id) ? threads.history(input.id) : null),
    'threads.reply': (input: { id: string; text: string }) => threads.reply(input.id, input.text),
    'threads.move': (input: { messageId: string; from: string; to: string }) =>
      threads.move(input.messageId, input.from, input.to),
    'threads.waiting': () => threads.waiting(),
    'threads.links': (input: { ids: string[] }) => threads.messageThreads(input.ids),
    // The same wherever the ask shows (Needs-you, its thread, a room's page): it closes in all of them.
    'asks.answer': async (input: { id: string; answer: string | string[] }) => {
      const ask = openAsk(input.id);
      await threads.answer(input.id, input.answer);
      app.time.respondToAsk(ask, 'answer');
    },
    'asks.dismiss': (input: { id: string }) => {
      const ask = openAsk(input.id);
      threads.dismiss(input.id);
      app.time.respondToAsk(ask, 'dismiss');
    },
    'majordomo.dismissError': (input: { messageId: string }) => threads.dismissError(input.messageId),
    'ui.viewing': (input: {
      agentId: string | null;
      panel: Panel | null;
      roomId: string | null;
      threadId?: string | null;
      focused: boolean;
    }) => {
      app.needsYou.setViewing(
        input.agentId,
        input.focused,
        input.panel === 'thread' ? (input.threadId ?? null) : null,
      );
      app.time.setViewing(input.agentId, input.focused, input.panel, input.roomId, input.threadId ?? null);
    },
    'ui.activity': () => app.time.personActive(),
    'ui.setBadge': (input: { count: number; image: string | null }) => setBadge(input.count, input.image),
    'terminal.open': (input: { agentId: string; cols: number; rows: number }) =>
      app.terminals.openFor(input.agentId, { cols: input.cols, rows: input.rows }),
    'terminal.write': (input: { id: string; data: string }) => app.terminals.write(input.id, input.data),
    'terminal.resize': (input: { id: string; cols: number; rows: number }) =>
      app.terminals.resize(input.id, input.cols, input.rows),
    'terminal.close': (input: { id: string }) => app.terminals.close(input.id),
    'terminal.list': () => app.terminals.list(),
    'permissions.respond': (input: {
      requestId: string;
      decision: { behavior: 'allow' } | { behavior: 'deny'; message: string };
    }) => {
      const agentId = askedBy(input.requestId);
      agents.respondPermission(input.requestId, input.decision);
      if (agentId) app.time.respondToAgent(agentId);
    },
    // An agent's questions, answered in its chat: through their ask, so it closes in Needs-you and
    // the thread too. An agent's prompt nobody raised as an ask is answered straight.
    'permissions.answer': async (input: { requestId: string; answers: string[] }) => {
      const ask = threads.openAsks().find((a) => a.kind === 'permission' && a.requestId === input.requestId);
      if (ask) {
        await threads.answer(ask.id, input.answers);
        app.time.respondToAsk(ask, 'answer');
        return;
      }
      const agentId = askedBy(input.requestId);
      agents.answerQuestion(input.requestId, input.answers);
      if (agentId) app.time.respondToAgent(agentId);
    },
    'permissions.context': (input: { requestId: string }) => agents.permissionContext(input.requestId),
    'engines.loginStatus': (input: { refresh?: boolean }) =>
      input.refresh ? app.refreshLogins() : app.logins(),
    'time.list': () => app.time.list(),
    'time.history': () => app.time.history(),
    'tokens.report': () => {
      const now = Date.now();
      return repos.tokenUse.report(midnight(now), midnight(now, -6));
    },
    'time.adjust': (input: { issueId: string; minutes: number }) =>
      app.time.adjust(input.issueId, input.minutes),
    'time.done': async (input: { issueId: string }) => {
      await app.time.done(input.issueId, 'person');
    },
    'time.uat': () => app.time.uat(),
    'time.uatStart': (input: { issueId: string } | { askId: string }) =>
      'issueId' in input ? app.time.startUatOn(input.issueId) : app.time.startUatFor(input.askId),
    'time.uatStop': () => app.time.stopUat(),
    'time.issues': () => app.time.pickable(),
    'time.away': () => app.time.aways(),
    'time.awayOffer': (input: { awayId: string; issueId: string }) =>
      app.time.awayOffer(input.awayId, input.issueId),
    'time.countAway': (input: { awayId: string; issueId: string; minutes?: number }) =>
      app.time.countAway(input.awayId, input.issueId, input.minutes),
    'time.uncountAway': (input: { awayId: string; issueId: string }) =>
      app.time.uncountAway(input.awayId, input.issueId),
    'time.dismissAway': (input: { awayId: string }) => app.time.dismissAway(input.awayId),
    'time.keepUat': (input: { awayId: string; minutes?: number }) =>
      app.time.keepUat(input.awayId, input.minutes),
    'time.deskAway': (input: { awayId: string; minutes?: number }) =>
      app.time.deskAway(input.awayId, input.minutes),
    'time.undeskAway': (input: { awayId: string }) => app.time.undeskAway(input.awayId),
    'time.own': () => app.time.own(),
    'time.place': (input: { messageId: string; to: { issueId: string } | { client: string | null } }) =>
      app.time.place(input.messageId, input.to),
    'settings.list': () => app.settings.all(),
    'settings.set': (input: { key: string; value: unknown }) => app.settings.set(input.key, input.value),
    'system.pickFolder': async (input: { title?: string }) => {
      const win = BrowserWindow.getFocusedWindow();
      const opts = { title: input.title, properties: ['openDirectory' as const] };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      return res.canceled ? null : (res.filePaths[0] ?? null);
    },
    'devServers.list': () => app.devServers.list(),
    'devServers.start': (input: { agentId: string }) => app.devServers.start(input.agentId, 'switch'),
    'devServers.stop': (input: { agentId: string; name: string }) =>
      app.devServers.stop(input.agentId, input.name),
    'devServers.logs': (input: { agentId: string; name: string }) =>
      app.devServers.logs(input.agentId, input.name),
    'devServers.open': async (input: { agentId: string; name: string }) => {
      // Only a server the app runs, and only on this machine: stricter than the window's link rule (shared/links).
      // urlOf builds a localhost URL today; the check keeps this handler from opening anything else if that changes.
      const url = app.devServers.urlOf(input.agentId, input.name);
      if (!url || !/^http:\/\/(localhost|127\.0\.0\.1):\d+(\/|$)/.test(url)) {
        throw new Error('That dev server isn’t running.');
      }
      await shell.openExternal(url);
    },
    'devServers.setup': (input: { roomId: string }) => app.devServers.setup(input.roomId),
    'updates.status': () => updateStatus(),
    'updates.check': () => checkForUpdate(),
    'updates.restart': () => restartToUpdate(),
    'system.editors': () => editorsFound(),
    'window.minimize': () => appWindow()?.minimize(),
    'window.maximize': () => {
      const win = appWindow();
      if (win?.isMaximized()) win.unmaximize();
      else win?.maximize();
    },
    'window.close': () => appWindow()?.close(),
  };
  return h satisfies Handlers;
}

export function registerIpc(app: App): void {
  const table = handlers(app);
  ipcMain.handle(
    INVOKE_CHANNEL,
    async (_e, channel: unknown, input: unknown): Promise<IpcResult<unknown>> => {
      if (typeof channel !== 'string' || !(channel in schemas)) {
        return { ok: false, error: `Unknown request: ${String(channel)}` };
      }
      const c = channel as Channel;
      const parsed = schemas[c].safeParse(input ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: `Invalid input for ${c}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        };
      }
      try {
        const value = await throughHold(app, c, () => (table[c] as (i: unknown) => unknown)(parsed.data));
        return { ok: true, value };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
