// Records as the UI sees them. Produced by src/core/db repositories.

import type { LinearSource } from './linear';
import type {
  AgentStatus,
  EngineId,
  PermissionMode,
  ShownPermission,
  TokenCounts,
  ToolAbout,
  TurnResult,
} from './agent-events';

export type RoomKind = 'repo' | 'workspace';

export interface Room {
  id: string;
  name: string;
  kind: RoomKind;
  /** Repo root, or workspace folder. */
  path: string;
  /** Repos attached to a workspace room. Empty for repo rooms. */
  repos: string[];
  /** Issues in flight it allows: null uses the default setting, 0 is unlimited. */
  issueLimit: number | null;
  /** How its dev server runs: the person's overrides, null where worked out from the worktree. */
  dev: RoomDevConfig;
  /** Where its Linear issues come from, set on its page. Null: none yet. */
  linear: LinearSource | null;
  createdAt: number;
}

export interface RoomDevConfig {
  /** Replaces `npm run dev`; may contain {port}. */
  command: string | null;
  /** A Node version, like "22" or "24.13". */
  node: string | null;
  /** The room's fixed port, stored when first given out. */
  port: number | null;
}

export interface Agent {
  id: string;
  /** Null for the majordomo, which isn't in any room. Workers stay in the room they were created in. */
  roomId: string | null;
  name: string;
  engine: EngineId;
  model: string | null;
  role: 'worker' | 'lead';
  sessionId: string | null;
  status: AgentStatus;
  /** Its own git worktree and branch, for agents in repo rooms. */
  worktreePath: string | null;
  branch: string | null;
  /**
   * Its worktrees of a workspace room's attached repos, made before its session
   * starts. Includes one of a repo detached since, while it has uncommitted changes.
   */
  repoWorktrees: RepoWorktree[];
  permissionMode: PermissionMode;
  createdAt: number;
  archivedAt: number | null;
  /**
   * A helper's issue (ME-162): it was made beyond its room's crew for this
   * issue, Urgent in Linear, while the crew was busy. It takes work on it only,
   * and is archived once the issue is done or released. Null for the rest.
   */
  helperFor: string | null;
}

/** Later steps of an issue the person can approve ahead (ME-162). */
export const APPROVAL_STEPS = ['merge', 'release'] as const;
export type ApprovalStep = (typeof APPROVAL_STEPS)[number];

export interface RepoWorktree {
  /** The repo, as the room's `repos` names it. */
  repo: string;
  path: string;
}

/** Every worktree the agent works in: its own (repo rooms), then those of attached repos. */
export function agentWorktrees(agent: Pick<Agent, 'worktreePath' | 'repoWorktrees'>): string[] {
  return [...(agent.worktreePath ? [agent.worktreePath] : []), ...agent.repoWorktrees.map((w) => w.path)];
}

/**
 * Where an open permission request would act: the agent's folder, and the file
 * the tool names and whether it exists yet.
 */
export interface PermissionContext {
  cwd: string | null;
  file: {
    path: string;
    /**
     * Within the agent's folder, or within its worktree of an attached repo
     * (`worktreeOf`, that repo's folder name); null when in neither.
     */
    relative: string | null;
    worktreeOf?: string;
    /**
     * In an attached repo's own folder (the person's checkout), not its
     * worktree of it: that repo's folder name. May be within its folder too.
     */
    checkoutOf?: string;
    exists: boolean;
  } | null;
}

/** A message waiting in the majordomo's queue. `from` is null for the person's own. */
export interface QueuedMessage {
  id: string;
  text: string;
  from: string | null;
  /** The agents it's from, when it's from agents (see the message body's `fromAgentIds`). */
  fromAgentIds?: string[];
  /** See the message body's `fromRoomIds`. */
  fromRoomIds?: string[];
  /** The decision (a Needs-you item's id) the person answered with it, from Needs-you. Once it's sent,
      its `answers` link says so (see MessageLink). */
  answering?: string;
  queuedAt: number;
}

/** Who messages from the app itself are from (a body's `from`). */
export const APP_SENDER = 'Two Maggots Estate';

/** One entry in an agent's chat transcript. */
export type MessageBody =
  /** `from`: who sent it when it wasn't the person (the majordomo, or a worker reporting back). */
  /** `queuedAt`: when the person wrote it, if it waited in the majordomo's queue. */
  /** `fromAgentIds`: the agents a report is from. The chat adds their rooms as they are when shown,
      so nothing stored goes stale; messages without it (older ones, the app's) show `from` alone. */
  /** `fromRoomIds`: the rooms a message from the app (no agent) is about, shown the same way.
      `quiet`: the person has seen what it says (SendOptions.quiet). */
  | {
      type: 'user';
      text: string;
      from?: string;
      fromAgentIds?: string[];
      fromRoomIds?: string[];
      queuedAt?: number;
      quiet?: true;
    }
  /** `roomId`: the room the majordomo's message is about (tell_papa), shown with its name as it is
      when shown. The room's latest message is its latest one with it (see RoomMessage). */
  | { type: 'assistant'; text: string; roomId?: string }
  /** For app tools, `agentIds`/`roomIds` (see ToolAbout) are what the call acted on: the room page credits
      calls by these, not by the names in `input`, which can come to mean someone else. */
  | ({
      type: 'tool';
      toolUseId: string;
      tool: string;
      input: unknown;
      ok?: boolean;
      summary?: string;
      /** Auto mode's classifier refused it, and why. */
      blocked?: string;
      startedAt: number;
      endedAt?: number;
    } & ToolAbout)
  | { type: 'turn_end'; result: TurnResult; text?: string }
  | { type: 'error'; message: string }
  /**
   * Something the app did, such as handing the agent a task. Links to `agentId`
   * if set. With `unsent`, the person's queued message that never went (`text`
   * is their words, as written; noteText says so).
   */
  | { type: 'note'; text: string; agentId?: string; unsent?: { reason: string } };

/**
 * Replaced by ThreadLink (src/shared/threads.ts, ME-224): removed once the
 * threads are wired in, with NeedsYouPayload's 'error', 'done' and 'decision'.
 *
 * How a message in the majordomo's chat is linked to what it's about: it asked
 * a decision, or asked it again; or it's the person's, and answers one from its
 * Needs-you card, is about one or a room (about_issue), or settled one (decided).
 */
export type LinkRole = 'asks' | 'updates' | 'answers' | 'about' | 'settles';

/** A decision, a room, or neither: about nothing in particular (Harvest, a general question). */
export type LinkTarget = { decisionId?: string; roomId?: string };

/** One thing a message is about. A message can have several. */
export interface MessageLink {
  /** The order links were made in. */
  seq: number;
  /** A message's id, or an ask_papa question's, for the person's answer to it. */
  messageId: string;
  role: LinkRole;
  decisionId: string | null;
  /** The room it names, or its decision's. */
  roomId: string | null;
  /** When the message was written (before it waited in the queue, if it did), or the question answered. */
  at: number;
}

/** A chat's links, and when they began to be kept (what earlier messages were about isn't known). */
export interface ChatLinks {
  links: MessageLink[];
  since: number;
}

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system';

export interface ChatMessage {
  id: string;
  agentId: string;
  role: MessageRole;
  body: MessageBody;
  createdAt: number;
}

export function roleForBody(body: MessageBody): MessageRole {
  switch (body.type) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'tool':
      return 'tool';
    default:
      return 'system';
  }
}

/** The Linear issue a task is for, as the majordomo looked it up. */
export interface IssueRef {
  id: string;
  title: string;
  url: string;
  /** Linear's git branch name for the issue. */
  branch?: string;
}

/** The time buttons' steps, in minutes, either way. */
export const ADJUST_STEPS = [5, 10, 15];

/** Time on one Harvest day. */
export interface DayTime {
  date: string; // YYYY-MM-DD, local
  hours: number;
}

/** Work a worker has run in the background past at least one check (ME-117). */
export interface LongRunningWork {
  agentId: string;
  /** When its background work began. */
  since: number;
  /** How long it had run at the latest check: a whole number of check intervals. */
  runningMs: number;
  /** What runs, as the engine describes it. */
  tasks: string[];
}

/**
 * Where a bit of activity came from: an agent working, the person in the
 * app, the person's UAT timer, or time away the person chose to count.
 */
export type TimeSource = 'agent' | 'person' | 'uat' | 'away';

/** The one UAT timer running: the person testing an issue outside the app. */
export interface UatTimer {
  issueId: string;
  startedAt: number;
  /** The last moment the app knew it was running. */
  lastSeenAt: number;
}

/** The UAT timer running, as the app shows it. */
export interface UatRun {
  issue: IssueRef;
  startedAt: number;
  /** As of the window's latest update: past it by more than a little, the app stopped seeing it run (see uatEnd). */
  lastSeenAt: number;
}

/** A UAT timer stops itself after this long, in case it was forgotten. */
export const UAT_MAX_MS = 5 * 60 * 60_000;

/** How often the app saves time under way (agents' work, the UAT timer), so a crash loses at most this much. */
export const SAVE_EVERY_MS = 60_000;

/**
 * How far a UAT timer counts, asked at `now`: up to its cap, and no further
 * than it was last seen running if the save ticks stopped (asleep, or the app
 * hung), as nothing after that is known real. Earlier than `now` means it's over.
 * The status bar's clock uses it too, so it shows only what counts.
 */
export function uatEnd(t: Pick<UatTimer, 'startedAt' | 'lastSeenAt'>, now: number): number {
  if (now - t.lastSeenAt > 2 * SAVE_EVERY_MS) return t.lastSeenAt;
  return Math.min(now, t.startedAt + UAT_MAX_MS);
}

/**
 * At most this much of one time away counts, from when the person left: any
 * longer, the rest was likely a lunch or a night. The same cap as the UAT
 * timer's: the person chose 5 h for both.
 */
export const AWAY_MAX_MS = UAT_MAX_MS;

/** Less than this of a time away left to count isn't worth asking about, nor offering on an issue. */
export const AWAY_MIN_MS = 60_000;

/**
 * Parts of a time away that can be counted, in minutes; an issue is offered those
 * that leave at least AWAY_MIN_MS of what it can take. Past an hour, whole hours.
 */
export const AWAY_STEPS = [5, 10, 15, 30, 60, 120, 180, 240];

/** An issue the person can put time on (a time away, a UAT timer, an unplaced message), and what's known of it. */
export interface PickIssue {
  issue: IssueRef;
  /** Its Linear project's name, as Linear last told it ("MB: 2026-Q4"): its client's code comes from it. Null: none, or not told yet. */
  project: string | null;
  /** The room it's in flight in, if it is. */
  roomId: string | null;
  /** When its time was last logged, if it has none open now: time on it is rework. */
  loggedAt: number | null;
}

/** What a time away can still count on one issue. */
export interface AwayOffer extends PickIssue {
  /** The person was on it just before leaving or just after coming back. */
  suggested: boolean;
  /** All it can count: what of the time away can count and the person hasn't spent yet, less what the issue counted anyway. */
  maxMs: number;
  /** Of AWAY_STEPS, those at least AWAY_MIN_MS shorter than maxMs (counted from when the person left). */
  minutes: number[];
  /** Already counted on it from this time away, and not logged yet: Undo takes it off. */
  countedMs: number;
  /**
   * Agents' time on it covers what's left of the time away, so it can't count
   * twice. Not when the person has counted it all elsewhere: then nothing can.
   */
  covered: boolean;
}

/** A time the person was away from the app, still asked about (ME-152). */
export interface TimeAway {
  id: string;
  /** When they were last seen, and when they came back. */
  startAt: number;
  endAt: number;
  /** What of it can count ends here: endAt, or AWAY_MAX_MS after startAt if they were away longer. */
  countEndAt: number;
  /**
   * Still to count: what of it the person hasn't spent yet, which an issue no
   * agent worked on then (one looked up in Linear, say) can take all of.
   */
  leftMs: number;
  /** Suggested issues first, then the others the person can pick (PickIssue), covered ones too. */
  offers: AwayOffer[];
}

export interface IssueTime {
  issue: IssueRef;
  /** Kept by the app from activity, as of `asOf`. */
  trackedMs: number;
  /** Of that, the UAT timer's (on its own: some may overlap other activity). */
  uatMs: number;
  /** Of that, time away the person counted. */
  awayMs: number;
  /** Added (or, below zero, taken off) by hand. */
  adjustMs: number;
  asOf: number;
  /** Its time keeps growing until the next update: an agent works on it, or the UAT timer runs on it. */
  growing: boolean;
  /** An agent is working on it. */
  working: boolean;
  /** It waits on the person (the majordomo reported on it). */
  waiting: boolean;
}

/** An issue's time from when it was done, for the majordomo to log. */
export interface IssueEntry {
  id: string;
  issueId: string;
  completedAt: number;
  days: DayTime[];
  sentAt: number | null;
}

/** A day's Business Operations time for one client (null: the person's own). */
export interface ClientDay extends DayTime {
  client: string | null;
}

/** Business Operations time handed to the majordomo to log, once a day. */
export interface BusinessEntry {
  id: string;
  createdAt: number;
  days: ClientDay[];
  sentAt: number | null;
}

/** The person's time in the app that's on no issue, as the Time tab shows it. */
export interface OwnTime {
  /** Business Operations time not handed over yet, per client (null: the person's own). */
  business: Array<{ client: string | null; ms: number }>;
  /** Messages of theirs (or questions they answered) the majordomo didn't say the subject of, oldest first. */
  unplaced: Array<{ messageId: string; text: string; at: number; ms: number }>;
  /** Waiting for what they respond to next, or for the majordomo to say what their message is about. */
  heldMs: number;
}

/** What the Time tab shows: today so far, and each entry handed to the majordomo to log. */
export interface TimeHistory {
  today: DayTime;
  entries: Array<IssueEntry & { issue: IssueRef }>;
  business: BusinessEntry[];
  /** Clients Business Operations time can go to without typing one. */
  clients: string[];
}

/** What shows in place of an agent's chat. */
/** 'thread': a thread's whole history (src/shared/threads.ts), with the thread in the view's `threadId`. */
export const PANELS = ['needs-you', 'time', 'settings', 'room', 'thread'] as const;
export type Panel = (typeof PANELS)[number];

/** How many days what agents used in tokens is kept. */
export const TOKEN_USE_KEEP_DAYS = 90;

/** Tokens used over a stretch of time, and the compactions in it. */
export interface TokenTotals extends TokenCounts {
  compactions: number;
}

/** What the Time tab shows of tokens used: today and the last 7 days (today included), in all and per agent. */
export interface TokenReport {
  today: TokenTotals;
  week: TokenTotals;
  /** The majordomo first, then the most used in the 7 days. `name` is null for an agent whose room was removed. */
  agents: Array<{
    agentId: string;
    name: string | null;
    role: Agent['role'] | null;
    engine: EngineId;
    today: TokenTotals;
    week: TokenTotals;
  }>;
}

/** An agent whose last this many tasks failed gets no new ones until the person looks (DelegationRepo.blocked). */
export const MAX_FAILURES_IN_A_ROW = 3;

/** A task the majordomo handed to a worker. */
export interface Delegation {
  id: string;
  leadAgentId: string;
  workerAgentId: string;
  task: string;
  /**
   * 'failed': it ended with an error. 'cancelled': cancelled or interrupted
   * (by the majordomo, the person or the app closing). 'paused': stopped by its
   * engine's usage limit, or paused by the person, so not the agent's failing;
   * its issue stays in flight, and it carries on at resumeAt.
   */
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'paused';
  /**
   * 'ask': answer a question, changing nothing (any engine, never on an issue).
   * 'plan': work out how (any engine). 'work': do it (Claude only).
   */
  phase: 'ask' | 'plan' | 'work';
  /** Plans asked of several agents at once share this. */
  planGroup: string | null;
  issue: IssueRef | null;
  /**
   * A plan with no issue yet: what it counts as in its room until it gets an
   * issue or is released (see DelegationRepo.issuesInFlight). Its plan round's
   * group, shared by follow-up plans to the same agent.
   */
  draft: string | null;
  /** The thread of a task with no issue (a plan with none yet, a question): the one the majordomo named. Null when it has an issue (its thread is the issue's). */
  threadId: string | null;
  resultText: string | null;
  createdAt: number;
  finishedAt: number | null;
  /** When its answer (for a plan group, the comparison) reached the majordomo. */
  reportedAt: number | null;
  /** When it was let go (release_tasks, or the agent's menu): it no longer keeps its agent from new tasks. */
  releasedAt: number | null;
  /** While it's paused: when it carries on by itself (its engine's usage limit resets then). */
  resumeAt: number | null;
}

/**
 * Why the data folder is on hold (ME-166): everything can be read, nothing runs
 * or changes. `copy`: it belongs to another folder, or doesn't say and may be a
 * copy. `sample`: made-up data.
 */
export interface Hold {
  why: 'copy' | 'sample';
  /** The person may say it's their real data now: copies, in the installed app. */
  canUse: boolean;
  /** The folder it was copied from, if it says. */
  from: string | null;
}

/**
 * What a Needs-you item is about. Being replaced by AskPayload (src/shared/threads.ts,
 * ME-224): needs_you rows narrow to 'question', 'permission' and 'crew', each in a thread.
 */
export type NeedsYouPayload =
  | ({ kind: 'permission' } & ShownPermission)
  /** `rooms`: the rooms the question is about, which show it waits on the person.
      `messageId`: the ask_papa call's card in the majordomo's chat. */
  | {
      kind: 'question';
      question: string;
      options?: string[];
      rooms?: RoomTag[];
      /** The issues it's about: the time spent answering it counts on them. */
      issues?: IssueRef[];
      messageId?: string;
      /** The person's answer, once given (as they resolved it): kept as their words to the majordomo. */
      answer?: string;
    }
  | { kind: 'error'; message: string }
  /**
   * Its turn ended. `messageId`: what it said last, which `summary` is read from
   * as it's listed (older items kept a shortened copy instead). Neither: it said
   * nothing. `asks`: the question that leaves to the person (needsAnswer), as listed.
   */
  | { kind: 'done'; messageId?: string; summary?: string; asks?: string }
  /**
   * The majordomo's message (`messageId`) leaves a decision to the person: plans
   * to choose from, a question at the end of a report, queued work to start.
   * Open until the majordomo passes on their answer (decided), what it was
   * about moves on (see LeadService.decisionSettled), or they dismiss it.
   * `room`: null for one about no room.
   */
  | ({ kind: 'decision' } & Decision & DecisionShown)
  /**
   * A room has more agents than its crew needs (crewSize): these idle ones can
   * be archived. `kept`: the person chose to keep them (set as it closes), so
   * no new offer comes until another agent there is spare.
   */
  | { kind: 'crew'; room: RoomTag; agentIds: string[]; kept?: boolean };

export type NeedsYouKind = NeedsYouPayload['kind'];

/** A room as an item names it: the name as it was, for the item's text. */
export interface RoomTag {
  id: string;
  name: string;
}

/** What a decision item is about. */
export interface Decision {
  room: RoomTag | null;
  /** One line: what the person decides. */
  question: string;
  /** The issue it's about, in flight or queued in its room. */
  issue?: IssueRef;
  /**
   * The latest hand-out of what it's about in flight in its room, as it was
   * asked. It settles once that's done or released, or left the room. Handing
   * it out again isn't an answer, so doesn't settle it.
   */
  handOut?: string;
  /**
   * The app's own ask to start this queued work: settles once that's gone from
   * the queue (started or dropped) or the room is full. A room has one: a newer
   * ask (what's next after a move, say) takes its place.
   */
  queuedId?: string;
  /**
   * The app's own ask to choose a plan. What's planned has one: a planner's
   * answer to a follow-up question asks it again. Handing the work out settles
   * it once the person has answered.
   */
  plan?: true;
}

/** A decision looked up by id, open or closed: what an answer to it reads as. */
export type AskedDecision = Pick<Decision, 'question' | 'room'>;

/**
 * What Needs-you shows with a decision, looked up as it's listed (never
 * stored with it).
 */
export interface DecisionShown {
  /** The message that last asked it. */
  messageId?: string;
  /** What was said about it, oldest first: the messages that asked it, and the person's replies. */
  thread?: ChatMessage[];
  /**
   * When the person last answered it since it was last asked: from its card
   * (maybe still in the majordomo's queue), or in a message the majordomo said
   * is about it.
   */
  answeredAt?: number;
}

/** What Needs-you shows with any item, looked up as it's listed (never stored with it). */
export interface ItemShown {
  /**
   * Answered, and that's on its way or being seen to (for a decision, the
   * majordomo or an agent is on it), so it doesn't wait on the person: Needs-you
   * leaves it out until that stops with it still open.
   */
  inHand?: true;
  /** Their latest answer to it that never went (the app closed while it was queued), unless answered since. */
  unsent?: { text: string; reason: string; createdAt: number };
  /**
   * An agent's questions whose prompt is gone (its turn ended, the app was
   * restarted): the answer goes to it as a message instead.
   */
  late?: true;
}

/** The rooms a Needs-you item waits on the person in. */
export function waitsIn(item: NeedsYouItem): string[] {
  if (item.kind === 'decision') return item.room ? [item.room.id] : [];
  if (item.kind === 'question') return item.rooms?.map((r) => r.id) ?? [];
  return [];
}

/** Items that keep an agent from going on until the person acts: prompts and questions. */
export function isBlocking(item: NeedsYouItem): boolean {
  return (
    item.kind === 'permission' || item.kind === 'question' || (item.kind === 'done' && Boolean(item.asks))
  );
}

/** Whether one of the majordomo's items waits on the person as the majordomo's own: anything
    blocking, or a decision not about a room (one about a room shows on that room instead). */
export function waitsOnMajordomo(item: NeedsYouItem): boolean {
  return isBlocking(item) || (item.kind === 'decision' && !item.room);
}

/** Whether an open item waits on the person now: an answered one being seen to doesn't. */
export function waitsOnPerson(item: NeedsYouItem): boolean {
  return !item.inHand;
}

/** Something waiting on the person. Open until resolved. */
export type NeedsYouItem = NeedsYouPayload &
  ItemShown & {
    id: string;
    agentId: string;
    createdAt: number;
    resolvedAt: number | null;
  };

/** Do-not-disturb hours, local time, as HH:MM. The window may cross midnight. */
export interface DoNotDisturb {
  enabled: boolean;
  start: string;
  end: string;
}

/**
 * What the majordomo asked, kept while it waits for space in its room: a
 * `delegate` (rows from before plans queued have no `tool`), or a `plan`, which
 * starts by asking for plans again.
 */
export type QueuedArgs =
  | {
      tool?: 'delegate';
      task: string;
      /** The agent to do it, or none: a new one in the room. */
      agent?: string;
      /** The new agent's name, when the majordomo gave one. Counts as taken while it waits. */
      name?: string;
      engine: EngineId;
      /** Absent: work. */
      phase?: Delegation['phase'];
      /** Only a plan can be without one. */
      issue?: IssueRef;
      direct?: boolean;
      /** The goal it was handed out under (the person's message then). */
      goalId: string;
    }
  | { tool: 'plan'; task: string; issue?: IssueRef; goalId: string };

/** Work (or a plan) waiting for space in its room's limit on issues in flight. */
export interface QueuedWork {
  id: string;
  roomId: string;
  /** 1 is next. */
  position: number;
  args: QueuedArgs;
  queuedAt: number;
}

/**
 * An issue in flight: handed out (to plan or work) and not yet done or
 * released. Or a plan with no issue yet, from its hand-out until it gets one
 * or is released.
 */
export interface InFlightIssue {
  /** Null: a plan with no issue (see draft). */
  issue: IssueRef | null;
  draft: string | null;
  /** What was first handed out: names a plan with no issue. */
  task: string;
  /** Work has been handed out on it, not only plans. */
  worked: boolean;
  roomId: string;
  /** Its latest hand-out, and who has it. */
  delegationId: string;
  workerAgentId: string;
  /** Its first hand-out since it was last done or released. */
  since: number;
}

/** What counts once in a room: an issue's id, or a plan with no issue's draft. */
export const inFlightKey = (x: { issue: IssueRef | null; draft: string | null }): string =>
  x.issue ? x.issue.id : `draft:${x.draft}`;

/**
 * The majordomo's latest message about a room: its latest message with the
 * room's id (tell_papa), or ask_papa question naming the room, whichever came
 * last. Worked out from the transcript when asked, never stored. Whether the
 * room waits on the person is its open decisions' (waitsIn), not this.
 */
export interface RoomMessage {
  roomId: string;
  messageId: string;
  text: string;
  createdAt: number;
}

/** A room's issues in flight against its limit, and what waits. */
export interface RoomLoad {
  roomId: string;
  /** Null: unlimited. */
  limit: number | null;
  /** At or over its limit. */
  full: boolean;
  inFlight: InFlightIssue[];
  queue: QueuedWork[];
  /** Its agents the majordomo can't hand tasks to, as their last few failed (DelegationRepo.blocked). */
  blocked: string[];
  /** Its agents with a paused task, and when each carries on (Delegation.resumeAt). */
  paused: Record<string, number>;
}
