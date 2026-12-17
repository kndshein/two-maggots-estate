// Every IPC payload (BUILD_SPEC section 7). Main validates inputs with these
// schemas; the renderer only imports types from here (plus channels.ts).

import { z } from 'zod';
import {
  AVAILABLE_ENGINES,
  PERMISSION_MODES,
  type AgentEvent,
  type EngineId,
  type EngineUsage,
  type PermissionDecision,
} from './agent-events';
import {
  ADJUST_STEPS,
  AWAY_STEPS,
  PANELS,
  type Agent,
  type AskedDecision,
  type ChatLinks,
  type ChatMessage,
  type Hold,
  type IssueRef,
  type PickIssue,
  type AwayOffer,
  type IssueTime,
  type LongRunningWork,
  type MessageLink,
  type NeedsYouItem,
  type OwnTime,
  type PermissionContext,
  type QueuedMessage,
  type TimeAway,
  type TimeHistory,
  type TokenReport,
  type UatRun,
  type Room,
  type RoomLoad,
  type RoomMessage,
} from './models';
import type { MessageThreads, NeedsYouRow, ThreadHistory, ThreadSummary } from './threads';
import { SETTING_KEYS, roomLimitOverride, type SettingKey, type Settings } from './settings';
import type { IssueSearch, LinearSignIn, LinearSourceOption, PrLink, RoomIssues } from './linear';
import { roomDevPatch, type DevServerInfo, type DevSetupInfo } from './dev-servers';

const id = z.string().min(1).max(100);
const path = z.string().min(1).max(4096);
const name = z.string().trim().min(1).max(80);
const cols = z.number().int().min(2).max(1000);
const rows = z.number().int().min(2).max(500);

export const schemas = {
  /** Why the data folder is on hold; null when it's the app's own, as usual. */
  'hold.status': z.object({}),
  /** "Use this copy as my real data": restarts into it. */
  'hold.use': z.object({}),
  'rooms.list': z.object({}),
  'rooms.create': z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('repo'), path, name: name.optional() }),
    z.object({
      kind: z.literal('workspace'),
      path,
      name: name.optional(),
      repos: z.array(path).max(50).default([]),
    }),
  ]),
  /** `issueLimit`: the room's own limit on issues in flight (null: the default, 0: none). */
  'rooms.update': z.object({
    id,
    name: name.optional(),
    repos: z.array(path).max(50).optional(),
    issueLimit: roomLimitOverride.optional(),
    /** Its dev server's command, Node and port; null: what the room's files say. */
    dev: roomDevPatch.optional(),
    /** Where its Linear issues come from; null: none. */
    linear: z
      .object({ kind: z.enum(['initiative', 'project']), id: z.string().trim().min(1).max(100) })
      .nullable()
      .optional(),
  }),
  /** Linear sign-in (the app's own, read only): where it stands. */
  'linear.status': z.object({}),
  /** Opens Linear's sign-in in the browser; resolves once signed in. */
  'linear.signIn': z.object({}),
  'linear.signOut': z.object({}),
  /** Initiatives and open projects, for a room's source. */
  'linear.sources': z.object({}),
  /** A room's open issues from its source; `refresh`: not from the last minute's fetch. */
  'linear.roomIssues': z.object({ roomId: id, refresh: z.boolean().optional() }),
  /** Pull requests for a room's issues in flight, by issue id. */
  'linear.prs': z.object({ roomId: id }),
  /** The person looks up an issue in Linear, to put time on it: by its ID, or words from its title. */
  'linear.search': z.object({ query: z.string().trim().min(2).max(200) }),
  /** Asks the majordomo, as the person, to plan an issue in a room. */
  'rooms.planIssue': z.object({ roomId: id, issueId: id, title: z.string().max(500) }),
  /** Each room's issues in flight against its limit, and its queue. */
  'rooms.load': z.object({}),
  /** The majordomo's latest message about each room. */
  'rooms.messages': z.object({}),
  /** Starts queued work now; `anyway` (confirmed by the person) goes over the room's limit. */
  'queue.start': z.object({ id, anyway: z.boolean().optional() }),
  'queue.drop': z.object({ id }),
  'queue.move': z.object({ id, by: z.union([z.literal(-1), z.literal(1)]) }),
  /**
   * "Stop counting" an abandoned issue in flight, until it's handed out again,
   * or a plan with no issue (by any of its delegations), for good.
   */
  'issues.release': z.union([z.object({ issueId: id }), z.object({ delegationId: id })]),
  'rooms.remove': z.object({ id }),
  /** The room's folder in File Explorer, or in the code editor Settings names. */
  'rooms.open': z.object({ id, where: z.enum(['explorer', 'editor']) }),
  'agents.list': z.object({}),
  'agents.create': z.object({
    roomId: id,
    name,
    model: z.string().trim().max(100).optional(),
    engine: z.enum(AVAILABLE_ENGINES).optional(),
  }),
  'agents.messages': z.object({ id }),
  /** What the messages in its chat are about: the majordomo's only, none for other agents. */
  'agents.links': z.object({ id }),
  /** `now`: to the majordomo mid-reply, straight in (steering) instead of queued. */
  'agents.send': z.object({ id, text: z.string().min(1).max(200_000), now: z.boolean().optional() }),
  'agents.queued': z.object({ id }),
  /** The Linear issue of the agent's latest task from the majordomo, if it named one. */
  'agents.issue': z.object({ id }),
  /** Takes one of the person's queued messages to the majordomo back; returns its text. */
  'agents.unqueue': z.object({ id, queuedId: id }),
  'agents.interrupt': z.object({ id }),
  'agents.releaseTasks': z.object({ id }),
  'agents.resumeTask': z.object({ id }),
  'agents.stop': z.object({ id }),
  'agents.stopBackground': z.object({ id }),
  'agents.longRunning': z.object({}),
  'agents.resume': z.object({ id }),
  /** The majordomo starts on a fresh session next time, with a summary of the work under way. */
  'agents.freshSession': z.object({ id }),
  'agents.archive': z.object({ id, discardChanges: z.boolean().optional() }),
  'agents.uncommitted': z.object({ id }),
  'agents.setPermissionMode': z.object({ id, mode: z.enum(PERMISSION_MODES) }),
  'devServers.list': z.object({}),
  /** Starts the agent's server on its room's port, replacing the one there. */
  'devServers.start': z.object({ agentId: id }),
  'devServers.stop': z.object({ agentId: id, name: z.string().max(40) }),
  'devServers.logs': z.object({ agentId: id, name: z.string().max(40) }),
  /** Opens a server the app runs in the browser. */
  'devServers.open': z.object({ agentId: id, name: z.string().max(40) }),
  /** How the room's server would start, for its settings. */
  'devServers.setup': z.object({ roomId: id }),
  'needsYou.list': z.object({}),
  /** Decisions by id, open or closed: what the person's answers in chat were to. */
  'needsYou.decisions': z.object({ ids: z.array(id).max(500) }),
  'needsYou.dismiss': z.object({ id }),
  'needsYou.answer': z.object({ id, answer: z.string().trim().min(1).max(20_000) }),
  'needsYou.reply': z.object({ id, text: z.string().trim().min(1).max(20_000) }),
  /** Threads (ME-224): every thread with anything in it, newest first. */
  'threads.list': z.object({}),
  /** A thread's whole history, from every chat. */
  'threads.history': z.object({ id }),
  /** The person writes in a thread (its reply box): to the majordomo, already placed in it. */
  'threads.reply': z.object({ id, text: z.string().trim().min(1).max(20_000) }),
  /** The person moves a message the majordomo placed in the wrong thread. */
  'threads.move': z.object({ messageId: id, from: id, to: id }),
  /** What Needs-you shows: a row per thread waiting on the person, and the majordomo's error. */
  'threads.waiting': z.object({}),
  /** Where each of these messages of a chat sits (MessageThreads), for grouping it by thread. */
  'threads.links': z.object({ ids: z.array(id).max(5_000) }),
  /**
   * The person answers one ask (a question's text, or one answer per question
   * of an AskUserQuestion): it closes, and goes to whoever asked.
   */
  'asks.answer': z.object({
    id,
    answer: z.union([
      z.string().trim().min(1).max(20_000),
      z.array(z.string().trim().min(1).max(20_000)).min(1).max(10),
    ]),
  }),
  /** Closes an ask unanswered (a crew offer: keeps the agents). Not a live prompt. */
  'asks.dismiss': z.object({ id }),
  /** Clears the majordomo's error row from Needs-you (`messageId`: the error's message). */
  'majordomo.dismissError': z.object({ messageId: id }),
  /** Which agent's chat the person has open, or the panel showing in its place (and whose, if a room's), and whether the window has focus. */
  'ui.viewing': z.object({
    agentId: id.nullable(),
    panel: z.enum(PANELS).nullable(),
    roomId: id.nullable(),
    /** The thread showing, with the 'thread' panel. */
    threadId: id.nullable().optional(),
    focused: z.boolean(),
  }),
  /** The person used the window (sent at most every so often while they do). */
  'ui.activity': z.object({}),
  /** The taskbar badge: an image the renderer drew, or none. */
  'ui.setBadge': z.object({
    count: z.number().int().min(0),
    image: z
      .string()
      .max(100_000)
      .regex(/^data:image\/png;base64,/)
      .nullable(),
  }),
  'terminal.open': z.object({ agentId: id, cols, rows }),
  'terminal.write': z.object({ id, data: z.string().max(100_000) }),
  'terminal.resize': z.object({ id, cols, rows }),
  'terminal.close': z.object({ id }),
  'terminal.list': z.object({}),
  'permissions.respond': z.object({
    requestId: id,
    decision: z.discriminatedUnion('behavior', [
      z.object({ behavior: z.literal('allow') }),
      z.object({ behavior: z.literal('deny'), message: z.string().max(2000) }),
    ]),
  }),
  /** Answers an agent's questions: one answer per question, in order. */
  'permissions.answer': z.object({
    requestId: id,
    answers: z.array(z.string().trim().min(1).max(20_000)).min(1).max(10),
  }),
  /** Where an open permission request would act (its file, inside the agent's folder or not). */
  'permissions.context': z.object({ requestId: id }),
  'engines.loginStatus': z.object({ refresh: z.boolean().optional() }),
  'time.list': z.object({}),
  'time.history': z.object({}),
  /** Tokens agents used today and in the last 7 days. */
  'tokens.report': z.object({}),
  /** Minutes added (or taken off) by hand: the 5, 10 and 15 minute buttons. */
  'time.adjust': z.object({
    issueId: id,
    minutes: z.number().refine((m) => ADJUST_STEPS.includes(Math.abs(m)), 'Adjust by 5, 10 or 15 minutes.'),
  }),
  'time.done': z.object({ issueId: id }),
  /** The UAT timer running, if any. */
  'time.uat': z.object({}),
  /**
   * Starts the UAT timer: on an issue the app keeps time for, or on what a
   * Needs-you card is about (its decision's issue, else its agent's latest task's).
   */
  'time.uatStart': z.union([z.object({ issueId: id }), z.object({ needsYouId: id })]),
  'time.uatStop': z.object({}),
  /** Issues the person can put time on (a UAT timer, an unplaced message): in flight, open, then the latest. */
  'time.issues': z.object({}),
  /** Time away from the app still asked about (ME-152). */
  'time.away': z.object({}),
  /** What a time away can count on an issue it doesn't offer: one the person's Linear lookup found. */
  'time.awayOffer': z.object({ awayId: id, issueId: id }),
  /** Counts a time away on an issue: all it can, or that many minutes of it from when the person left. */
  'time.countAway': z.object({
    awayId: id,
    issueId: id,
    minutes: z
      .number()
      .refine((m) => AWAY_STEPS.includes(m), `Count ${AWAY_STEPS.join(', ')} minutes, or all of it.`)
      .optional(),
  }),
  /** Takes off what was counted on the issue from a time away. */
  'time.uncountAway': z.object({ awayId: id, issueId: id }),
  /** "Not work": stops asking about a time away. */
  'time.dismissAway': z.object({ awayId: id }),
  /** The person's time in the app that's on no issue (ME-186). */
  'time.own': z.object({}),
  /** Says what an unplaced message's time was for: an issue, or a client's Business Operations (null: the person's own). */
  'time.place': z.object({
    messageId: id,
    to: z.union([
      z.object({ issueId: id }),
      z.object({ client: z.string().trim().min(1).max(200).nullable() }),
    ]),
  }),
  'settings.list': z.object({}),
  /** Only the person's settings: the value is checked against the setting's own type in main. */
  'settings.set': z.object({ key: z.enum(SETTING_KEYS), value: z.unknown() }),
  'system.pickFolder': z.object({ title: z.string().max(200).optional() }),
  'updates.status': z.object({}),
  /** Checks GitHub for a newer release now, and downloads it if there is one. */
  'updates.check': z.object({}),
  'updates.restart': z.object({}),
  /** Which of the editors Settings offers are on PATH. */
  'system.editors': z.object({}),
  'window.minimize': z.object({}),
  /** Maximises the window, or restores it if it's maximised. */
  'window.maximize': z.object({}),
  'window.close': z.object({}),
} as const;

export type Channel = keyof typeof schemas;
export type Input<C extends Channel> = z.input<(typeof schemas)[C]>;

export interface EngineLogin extends EngineUsage {
  engine: EngineId;
  displayName: string;
  /** Where its usage comes from: the engine's EngineInfo.usageNote. */
  usageNote: string;
  ok: boolean;
  detail: string;
  /** When the limits were reported (they may be from an earlier run). */
  limitsAt?: number;
  checkedAt: number;
}

export interface Outputs {
  'hold.status': Hold | null;
  'hold.use': void;
  'rooms.list': Room[];
  'agents.list': Agent[];
  'rooms.create': Room;
  'rooms.update': Room;
  'rooms.remove': void;
  'rooms.open': void;
  'rooms.load': RoomLoad[];
  'rooms.messages': RoomMessage[];
  'linear.status': LinearSignIn;
  'linear.signIn': void;
  'linear.signOut': void;
  'linear.sources': LinearSourceOption[];
  'linear.roomIssues': RoomIssues;
  'linear.prs': Record<string, PrLink[]>;
  'linear.search': IssueSearch;
  'rooms.planIssue': void;
  'queue.start': void;
  'queue.drop': void;
  'queue.move': void;
  'issues.release': void;
  'agents.create': Agent;
  'agents.messages': ChatMessage[];
  'agents.links': ChatLinks;
  'agents.send': void;
  'agents.queued': QueuedMessage[];
  'agents.issue': IssueRef | null;
  'agents.unqueue': string;
  'agents.interrupt': void;
  /** What was let go, for the person. */
  'agents.releaseTasks': string;
  'agents.resumeTask': string;
  'agents.stop': void;
  'agents.stopBackground': void;
  'agents.longRunning': LongRunningWork[];
  'agents.resume': void;
  'agents.freshSession': void;
  'agents.archive': void;
  'agents.uncommitted': string[];
  'agents.setPermissionMode': void;
  'devServers.list': DevServerInfo[];
  'devServers.start': DevServerInfo;
  'devServers.stop': void;
  'devServers.logs': string;
  'devServers.open': void;
  'devServers.setup': DevSetupInfo;
  'needsYou.list': NeedsYouItem[];
  'needsYou.decisions': Record<string, AskedDecision>;
  'needsYou.dismiss': void;
  'needsYou.answer': void;
  'needsYou.reply': void;
  'threads.list': ThreadSummary[];
  'threads.history': ThreadHistory;
  'threads.reply': void;
  'threads.move': void;
  'threads.waiting': NeedsYouRow[];
  'threads.links': MessageThreads[];
  'asks.answer': void;
  'asks.dismiss': void;
  'majordomo.dismissError': void;
  'ui.viewing': void;
  'ui.activity': void;
  'ui.setBadge': void;
  'terminal.open': { id: string; backlog: string };
  'terminal.write': void;
  'terminal.resize': void;
  'terminal.close': void;
  'terminal.list': OpenTerminal[];
  'permissions.respond': void;
  'permissions.answer': void;
  'permissions.context': PermissionContext | null;
  'engines.loginStatus': EngineLogin[];
  'time.list': IssueTime[];
  'time.history': TimeHistory;
  'tokens.report': TokenReport;
  'time.adjust': void;
  'time.done': void;
  'time.uat': UatRun | null;
  /** The issue it started on, or null if the card is about none (pick one instead). */
  'time.uatStart': IssueRef | null;
  'time.uatStop': void;
  'time.issues': PickIssue[];
  'time.away': TimeAway[];
  'time.awayOffer': AwayOffer;
  'time.countAway': void;
  'time.uncountAway': void;
  'time.dismissAway': void;
  'time.own': OwnTime;
  'time.place': void;
  'settings.list': Settings;
  'settings.set': void;
  'system.pickFolder': string | null;
  'updates.status': UpdateStatus;
  'updates.check': void;
  'updates.restart': void;
  'system.editors': string[];
  'window.minimize': void;
  'window.maximize': void;
  'window.close': void;
}

/** Events main pushes to the renderer on the `estate:event` channel. */
export type AppEvent =
  | { type: 'agent-event'; agentId: string; event: AgentEvent }
  /** A transcript entry was added or changed. Upsert by id. */
  | { type: 'message'; message: ChatMessage }
  /** What a message is about changed: these are all its links now. */
  | { type: 'links-changed'; agentId: string; messageId: string; links: MessageLink[] }
  | {
      type: 'permission-resolved';
      agentId: string;
      requestId: string;
      outcome: PermissionDecision['behavior'] | 'cancelled';
    }
  | { type: 'rooms-changed'; rooms: Room[] }
  /** Issues in flight per room, a limit or a queue changed. */
  | { type: 'room-load-changed'; load: RoomLoad[] }
  /** The majordomo's latest message about a room, or whether one waits on the person, changed. */
  | { type: 'room-messages-changed'; messages: RoomMessage[] }
  | { type: 'agents-changed'; agents: Agent[] }
  /** The majordomo's queue changed. */
  | { type: 'queue-changed'; agentId: string; queued: QueuedMessage[] }
  | { type: 'login-changed'; logins: EngineLogin[] }
  /** The app's Linear sign-in changed. */
  | { type: 'linear-changed'; linear: LinearSignIn }
  /** A setting changed (`key`); `settings` has them all. */
  | { type: 'settings-changed'; key: SettingKey; settings: Settings }
  /** Time kept per open issue, the UAT timer, time away asked about, or the person's time on no issue, changed. */
  | { type: 'time-changed'; issues: IssueTime[]; uat: UatRun | null; away: TimeAway[]; own: OwnTime }
  /** Which agents have their terminal open. */
  | { type: 'terminals-changed'; terminals: OpenTerminal[] }
  /** The dev servers the app runs changed. */
  | { type: 'dev-servers-changed'; servers: DevServerInfo[] }
  /** Background work past a check changed (ME-117). */
  | { type: 'long-running-changed'; work: LongRunningWork[] }
  /** The open Needs-you items changed. */
  | { type: 'needs-you-changed'; items: NeedsYouItem[] }
  /** The threads, or what waits on the person in them, changed: all of each, as listed now. */
  | { type: 'threads-changed'; threads: ThreadSummary[]; waiting: NeedsYouRow[] }
  /** These messages' thread links changed: each as it now is (threadIds empty once it has none). */
  | { type: 'thread-links-changed'; links: MessageThreads[] }
  /** Show this thread (a notification about it was clicked). */
  | { type: 'show-thread'; threadId: string }
  /** Show this agent (a notification was clicked). */
  | { type: 'open-agent'; agentId: string }
  /** Show the Needs-you panel (the app was launched again, e.g. from a notification). */
  | { type: 'show-needs-you' }
  | { type: 'update-status'; status: UpdateStatus };

/** Where updating stands, for Settings and the status bar. */
export type UpdateState =
  /** Not the installed Windows app (`npm start`): it never checks. */
  | { state: 'off' }
  /** Not checked yet since the app started. */
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'up-to-date'; checkedAt: number }
  /** `received` and `total` are bytes of the update package. */
  | { state: 'downloading'; version: string; received: number; total: number }
  /** Downloaded: restarting starts it (or the next start does). */
  | { state: 'ready'; version: string }
  | { state: 'failed'; error: string };

/** `current`: the version running now. */
export type UpdateStatus = { current: string } & UpdateState;

/** A terminal running an agent's session. */
export interface OpenTerminal {
  id: string;
  agentId: string;
}

/** Result envelope: main never throws across IPC, so messages stay readable. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The API preload exposes as `window.estate`. */
export interface EstateApi {
  invoke<C extends Channel>(channel: C, input: Input<C>): Promise<Outputs[C]>;
  onEvent(listener: (event: AppEvent) => void): () => void;
  /** Output from one terminal. */
  onTerminalData(terminalId: string, listener: (data: string) => void): () => void;
}
