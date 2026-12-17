// The majordomo's tools (BUILD_SPEC phase 5): see the rooms and agents, hand
// tasks to agents (creating one if needed), check on them, collect
// their answers. Every hand-off is logged in `delegations`, and when a worker's
// turn ends the majordomo gets a message, so it never has to poll.
//
// Guardrails: only the majordomo gets these tools (one level deep); it may
// answer a worker's tool prompt for the person, but never approve a plan (an
// agent asking to leave plan mode, a planner's tools, or work after a plan the
// person hasn't replied to) or a question's tools; at most 5 agents per goal, and as many tasks
// out at once per engine as its cap (the person's setting); an agent whose
// last 3 tasks failed needs the person (DelegationRepo.blocked), until a turn
// of its own succeeds or the person lets those tasks go.
//
// Rooms limit their issues in flight (DelegationRepo.issuesInFlight): a plan
// or work on a new issue for a full room waits in the room's queue (work_queue)
// until the person starts it. Plans count from their hand-out, the planners of
// one plan round as one, and a plan with no issue counts until it gets one or
// is released. Work without an issue and more plans or work on an issue already
// in flight there always go through. Once there's space, queued work starts on
// its own if the person's setting says so (rooms.autoStartQueued); otherwise
// the majordomo is told (announceFreeSlots), asks the person, and starts it
// (start_queued) only if they say yes. A plan or work on an issue that's Urgent
// in Linear (deps.priority) skips the room's limit and its queue, but never an
// engine's cap.
//
// Each room keeps a crew (crewSize): a Claude agent per issue it may have in
// flight, and one Antigravity agent. A task for a room and no particular agent
// goes to a free crew agent (crewAgent); a new one is made only while the crew
// is short, and with none free it's refused (or waits in the queue). For an
// urgent issue, a helper agent is made outside the crew instead (if the
// person's setting allows: rooms.urgentHelpers); it takes tasks on that issue
// only, and is archived once the issue is done or released (retireHelpers).
//
// Plan first, then work (the person's way of working): `plan` asks a Claude
// and an Antigravity agent for a plan each; the majordomo compares them for the
// person. Work goes only to Claude agents, and only once a message of the
// person's was about the issue's latest plan (planChosen), to its planner or
// another agent (or for a short, direct command). Antigravity only plans and
// researches. The person can approve an issue's later steps (merge, release)
// ahead: decided records that (issue_approvals), and list_rooms shows it, so
// the majordomo goes on without asking again.
//
// The majordomo says what each message of the person's is about (about_issue)
// and which decisions it settles (decided), and that's kept (message_links): an
// agent whose issue still waits on a decision gets nothing from a message about
// something else (checkInstructs).

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  APP_SENDER,
  MAJORDOMO_NAME,
  type AgentManager,
  type HeldName,
  type OpenPermission,
  type TurnResult,
} from '../agents/agent-manager';
import { answeredQuestion } from '../agents/chat-text';
import { turnFailed } from '../../shared/agent-events';
import type { LeadNews, Repos, StoredNews } from '../db';
import type { DevServerService } from '../dev/dev-servers';
import type { AppTool, EngineId, ToolCall, UsageLimit } from '../engines/types';
import { AVAILABLE_ENGINES } from '../../shared/agent-events';
import { isAttached, type RoomRegistry } from '../rooms/room-registry';
import { agentUncommitted, currentBranch, readableRepoWorktrees, uncommittedFiles } from '../rooms/worktrees';
import {
  inFlightKey,
  agentWorktrees,
  APPROVAL_STEPS,
  MAX_FAILURES_IN_A_ROW,
  type Agent,
  type ApprovalStep,
  type ChatMessage,
  type Decision,
  type Delegation,
  type InFlightIssue,
  type IssueRef,
  type LinkTarget,
  type NeedsYouItem,
  type QueuedArgs,
  type QueuedWork,
  type Room,
  type RoomLoad,
  type RoomTag,
} from '../../shared/models';
import { nameKey } from '../../shared/name-key';
import { NEEDS_ANSWER, needsAnswer } from '../../shared/needs-answer';
import { crewSize, DEFAULT_ROOM_LIMIT, issueLimitOf } from '../../shared/settings';
import type { Question } from '../../shared/questions';
import { senderLabel, senders } from '../../shared/senders';
import type { AskedBy } from '../notify/needs-you';
import type { TimeKeeper } from '../time/time-keeper';
import { writtenAt } from '../../shared/replied';
import { DEFAULT_LIMIT, MAX_LIMIT, chatPage, readMessage, searchChats, type Chat } from './chat-reader';
import { BackgroundWatch, CHECK_EVERY_MS, type LongRunningWork } from '../agents/background-watch';
import { asksPerson } from './asks-person';
import type { IThreadService, ThreadPeers } from '../threads/types';
import type { AskRow, AskSettle, Thread } from '../../shared/threads';

export const MAX_AGENTS_PER_GOAL = 5;
/** Tasks per goal before the majordomo has to check with the person: stops hand-off loops. */
export const MAX_TASKS_PER_GOAL = 10;
/** Once its background work has ended, how long an agent has to pick up again on its own. */
export const BACKGROUND_WAKE_MS = 5_000;

/** How a task ended. */
type EndedStatus = Exclude<Delegation['status'], 'running'>;

/** The status a task ends with, by how its agent's turn ended. */
const STATUS_OF: Record<TurnResult, EndedStatus> = {
  success: 'done',
  error: 'failed',
  interrupted: 'cancelled',
  // Not the agent's fault: its issue stays in flight, for when the limit resets.
  limited: 'paused',
};

/** How its task ended, for a message about what came after (endedAs). */
const ENDED_AS: Record<EndedStatus, string> = {
  cancelled: 'was cancelled',
  failed: 'failed',
  paused: 'was paused at the usage limit',
  done: 'was reported',
};

/** How a task ended, for its report to the majordomo: "<agent> … the task". */
const REPORTED_AS: Record<EndedStatus, string> = {
  done: 'finished',
  failed: 'stopped with an error on',
  paused: "was stopped by its engine's usage limit on",
  cancelled: 'was interrupted on',
};

/**
 * A task paused at the usage limit with no reset time known (no limit at 0%
 * reported, nor one in the error) tries again this much later: if the limit
 * still holds, it pauses again.
 */
export const RESUME_RETRY_MS = 30 * 60_000;
/** setTimeout's longest wait: a later resume is waited for in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Linear's priority for Urgent. */
const URGENT_PRIORITY = 1;
/** How a step of an issue is named, in the person's words or the decision's question, to be approved. */
const STEP_NAMED: Record<ApprovalStep, RegExp> = { merge: /\bmerg/i, release: /\brelease/i };

/** How long the engine's error says until its limit resets ("Resets in 41h36m"), in ms. */
export function resetsIn(text: string): number | undefined {
  const m = /resets? in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i.exec(text);
  if (!m || !(m[1] || m[2] || m[3])) return undefined;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

/** A time for the majordomo to pass on: the person's own clock, with the day. */
const localTime = (at: number) =>
  new Date(at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** Why a blocked agent (DelegationRepo.blocked) gets no task, after its name. */
const BLOCKED_WHY = `has failed its last ${MAX_FAILURES_IN_A_ROW} tasks`;
/** How a blocked agent gets tasks again. */
const UNBLOCK_HOW =
  'It gets tasks again once a turn of its own succeeds (the person writing to it, say), or once the person lets those tasks go (release_tasks, or "Let go of failed tasks" in its menu).';

/** The agent queued work is for, if one. */
const agentOf = (q: QueuedWork): string | undefined => (q.args.tool === 'plan' ? undefined : q.args.agent);

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
/**
 * Text as its words, padded with spaces, so a containment check matches whole
 * words in order ("no" isn't in "know"). Case, punctuation and curly quotes don't count.
 */
const wordsOf = (t: string) => {
  const words = t
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);
  return words.length ? ` ${words.join(' ')} ` : '';
};

/** Whether words (wordsOf) are enough to be told apart from anyone's: "yes, go ahead" is said of anything. */
const distinct = (words: string) => words.trim().split(' ').length >= 4;

/** Whether `quote` is, word for word, in one of these messages of the person's. */
const quotedFrom = (theirs: ChatMessage[], quote: string): boolean => {
  const quoted = wordsOf(quote);
  return !!quoted && theirs.some((m) => wordsOf((m.body as { text: string }).text).includes(quoted));
};

/**
 * How much of a task the majordomo sees again (it wrote the whole task): enough
 * to tell tasks apart.
 */
const TASK_GIST = 200;
const gist = (task: string) => clip(task, TASK_GIST);
/** A room as Needs-you items name it. */
const tagOf = (r: Room): RoomTag => ({ id: r.id, name: r.name });

/**
 * A reply as it goes into a report: whole up to `n` characters, else cut with a
 * line saying so, since `collect` leaves out answers already reported.
 */
const reported = (t: string, n: number, rest = ': collect with full: true for the rest') =>
  t.length > n
    ? `${t.slice(0, n)}…\n\n(Cut at ${n.toLocaleString('en-US')} of ${t.length.toLocaleString('en-US')} characters${rest}.)`
    : t;

/** Plans are reported whole, to be compared; this only stops a runaway one. */
const PLAN_REPORT_MAX = 40_000;
const TASK_REPORT_MAX = 3_000;

/** A git branch name that can't be read as an option or escape the refs. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

const issueInput = z
  .object({
    id: z.string().min(1).max(40).describe('Like GRN-42.'),
    title: z.string().min(1).max(500),
    url: z.string().url().max(500),
    branch: z
      .string()
      .regex(BRANCH)
      .optional()
      .describe("Linear's git branch name for the issue (gitBranchName): work on it happens on that branch."),
  })
  .optional()
  .describe('The Linear issue this is for, from get_issue. The app keeps its time.');

const READ_ONLY =
  "don't edit files, run commands that change anything, or create or change anything in Linear or GitHub. Reading code, searching and research are fine.";
const PLAN_NOTE = `Plan only, don't do it yet: ${READ_ONLY} Lay out the options, check whether each is viable and what it affects downstream, and recommend one. End with your recommended plan as a numbered list. (From the majordomo: the person chooses before any work starts.)`;
const ASK_NOTE = `Answer only: ${READ_ONLY} Keep the answer short and point to file:line. ${NEEDS_ANSWER} (From the majordomo.)`;
const WORK_NOTE = `(From the majordomo. When you're done, end with a short summary of what you did and anything left open. ${NEEDS_ANSWER} Work you start in the background (a command, a subagent) keeps your task open until it ends, but nothing watches an outside check like CI: don't end a reply waiting on one; wait for it in your turn, or watch it in the background.)`;
const NOTE: Record<Delegation['phase'], string> = { plan: PLAN_NOTE, ask: ASK_NOTE, work: WORK_NOTE };
/** Heads the issue as Linear had it, in a task's message. */
const ISSUE_NOW = 'The issue in Linear as it is now (read it there again for anything newer):';
/** What a paused task's agent is told when it carries on (resumeDue). */
const CARRY_ON =
  'Your task was paused (the usage limit, or the person paused it) and can carry on now: pick it up from where you stopped. Any work you ran in the background was stopped at the pause; start it again if you still need it.';
/** How a paused task's agent is freed for other work. */
const FREE_PAUSED = 'cancel it to free the agent';
/** What a hand-out of each phase is called. */
const NOUN: Record<Delegation['phase'], string> = { plan: 'plan', ask: 'question', work: 'task' };
const json = (v: unknown) => JSON.stringify(v, null, 2);
/** Setting: the majordomo's error the person dismissed (ThreadPeers.dismissError), by its message id. */
const DISMISSED_ERROR = 'threads.dismissedError';
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

/** Finds a room or agent by id, or by a name only one has. `describe` tells apart ones that share it. */
function byRef<T extends { id: string; name: string }>(
  items: T[],
  ref: string,
  what: string,
  list: string,
  describe: (x: T) => string = (x) => x.id,
): T {
  const byId = items.find((x) => x.id === ref);
  if (byId) return byId;
  const named = items.filter((x) => nameKey(x.name) === nameKey(ref));
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1) {
    throw new Error(
      `More than one ${what} is called "${ref}": ${named.map(describe).join('; ')}. Use its id.`,
    );
  }
  throw new Error(`No ${what} called "${ref}". Use ${list} to see them.`);
}

interface ReadChatArgs {
  agent?: string;
  search?: string;
  before?: string;
  message?: string;
  limit?: number;
  tools?: boolean;
}
// Linear is only reachable through the majordomo's connector, so the app can only tell it.
// Only if it hasn't started: rework after issue_done, or the person's own status, mustn't go back.
const startsNow = (issue: IssueRef) =>
  `${issue.id} starts now: if it hasn't started in Linear (unstarted or backlog), set it to its team's started status.`;
/** The `making` key of a helper being made for the issue (startMaking). */
const helperKey = (room: Room, engine: EngineId, issue: IssueRef) =>
  `${room.id}:${engine}:helper:${issue.id}`;

const overLimit = (room: Room, issue: IssueRef) =>
  `Started over ${room.name}'s limit on issues in flight: ${issue.id} is Urgent in Linear. Tell the person.`;

interface DelegateArgs {
  task: string;
  room?: string;
  agent?: string;
  name?: string;
  engine?: EngineId;
  phase?: Delegation['phase'];
  issue?: IssueRef;
  direct?: boolean;
  /** Set by `plan` for the agents it asks together. */
  planGroup?: string;
}

/** What the majordomo said in its turn under way (LeadService.said). */
interface Said {
  message: Set<string>;
  also: Set<string>;
  quotes: Array<{ words: string; about: Set<string> }>;
  /** The messages tell_papa made: they aren't the reply's own text, and their decisions cover its questions (with no decision, one about a room the app marks a card for, like plans compared, queued work or an agent's question, is on that card). */
  told: Set<string>;
  /** What its tell_papa calls with no decision said, and about which room: a question there may have no card either. */
  undecided: Array<{ text: string; roomId?: string }>;
  /** stopCheck sent it back once already. */
  sentBack: boolean;
}

const nothingSaid = (): Said => ({
  message: new Set(),
  also: new Set(),
  quotes: [],
  told: new Set(),
  undecided: [],
  sentBack: false,
});

/** What stopCheck sends the majordomo back with, when its reply asks the person something no card holds. */
export const ASK_ON_A_CARD =
  "Your reply asks the person something, but you opened no decision this turn (a card the app marks, like plans compared, queued work or an agent's question, holds only what you told about its room, not your reply), so it isn't in Needs-you. Ask it now with tell_papa and a decision: for its room, or with no room when it's about no room. If it asks an open decision again, give that one's id as updates. Keep tell_papa's text to the question, and end after it without another word: your reply already says the rest. If your reply asks them nothing that's still to ask (a question you quoted or answered, or one already seen to, say), end now without another word.";

/** What a tell_papa call says of the decision it leaves to the person. */
interface AskedInChat {
  question: string;
  issueId?: string;
  updates?: string;
  queuedId?: string;
  separate?: boolean;
}

interface CheckOpts {
  /** The goal queued work was handed out under. */
  goalId?: string;
  /** Queued work being started (or checked). */
  queued?: QueuedWork;
  /** Start it anyway, as the person asked: over the room's limit (never an engine's cap). */
  anyway?: boolean;
  /** How many tasks it hands out under its goal (a plan round: one per engine). */
  tasks?: number;
  /** The majordomo's tool call it's for: notes the agents and room it acts on. */
  call?: ToolCall;
  /** A plan's planner, got before any was asked (askAll): used instead of finding one. */
  planner?: CrewPick;
  /** Its issue is Urgent in Linear: it skips the room's limit and queue, and may bring in a helper. */
  urgent?: boolean;
}

/**
 * Who does a task for a room (crewAgent): a free agent of its crew, claimed,
 * or a new one, counted toward the crew until `making` is called, and its
 * name if already held. `helper`: the new one is a helper for that urgent
 * issue, outside the crew (counted as that issue's helper until `making` is called).
 */
interface CrewPick {
  agent?: Agent;
  making?: () => void;
  held?: HeldName;
  helper?: string;
}

/** News on its way to the majordomo (LeadNews, by its id) of these delegations, and whether it has reached it. */
interface Telling {
  newsId: string;
  ids: string[];
  read: boolean;
}

interface Checked {
  phase: Delegation['phase'];
  engine: EngineId;
  lead: Agent;
  room?: Room;
  existing?: Agent;
  goalId: string;
  /**
   * A plan, or work on an issue, in a room: it counts toward the room's limit
   * as `key` (inFlightKey). `draft`: a plan with no issue, under that draft.
   * `link`: the plan with no issue this work follows, which becomes its issue.
   */
  counted: { room: Room; key: string; draft?: string; link?: string } | null;
  /** Queue it instead: the room is full, or other queued work there could start first. */
  wait: 'full' | 'behind' | null;
  /** It goes over the room's limit, being urgent. */
  over: boolean;
  /** It puts its issue in flight in the room, so the issue starts in Linear. */
  starts: boolean;
}

export class LeadService {
  /** Plan groups still being handed out: not reported until all are asked. */
  private openGroups = new Set<string>();
  /** Plan rounds that got at least one planner going: a queued plan that did has started. */
  private sentGroups = new Set<string>();
  /** Plan groups being reported to the majordomo (or already were): never twice. */
  private reportedGroups = new Set<string>();
  /**
   * Agents being handed a task: switching branches takes a while, and a second
   * delegate meanwhile mustn't give the same agent another one.
   */
  private claimed = new Set<string>();
  /** Wakes at the next paused task's resumeAt (scheduleResume). */
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set once the engines' sign-ins and limits are known (start): nothing carries on before. */
  private started = false;
  /** Set at quit (stop): from then nothing carries on, even before the agents start closing. */
  private stopped = false;
  /** In resumeDue: what it does (a send, changed()) can call it again. */
  private resuming = false;
  /**
   * How often each paused task has carried on since it was last paused with a
   * reset time known. One paused without tries again every RESUME_RETRY_MS and
   * may stop again each time: the majordomo hears of the first try only.
   */
  private carriedOn = new Map<string, number>();
  /** Per room and engine, new agents being made for its crew: they count toward it already. */
  private making = new Map<string, number>();
  /**
   * Issues being handed out per room: switching branches and creating agents
   * take a while, and a second delegate meanwhile mustn't take the same space.
   */
  private reserved = new Map<string, Set<string>>();
  /**
   * Per room, the queued work the majordomo was told could start
   * (announceFreeSlots): not again until the room fills up or its queue
   * changes (work starts, is dropped or moved).
   */
  private announced = new Map<string, Set<string>>();
  /** Queued work being started: a second Start mustn't run it twice. */
  private starting = new Set<string>();
  /**
   * Helpers being archived (retireHelpers); ones that couldn't be, not tried
   * again until a turn of theirs ends (they may have committed); and ones the
   * majordomo was told were kept, once.
   */
  private retiring = new Set<string>();
  private keptHelpers = new Set<string>();
  private toldKept = new Set<string>();
  /**
   * By agent: a task whose agent ended its turn with work still running in the
   * background (or just ended there). It stays open until a turn ends with
   * none left. `awaited`: the tasks it ended a turn waiting on; it's owed a
   * nudge if it doesn't pick up by itself once they end (not if they turned
   * out to be servers, which nobody waits on: see AgentManager.awaitedBackground). `reported`: the
   * task was reported at a check while the work still ran; it's held on until
   * the agent finishes, so the majordomo hears so once (see finished), unless
   * `stopped` (the person or majordomo stopped the work).
   */
  private readonly watch: BackgroundWatch;
  private holding = new Map<
    string,
    {
      delegationId: string;
      awaited: Set<string>;
      nudged: boolean;
      wake?: ReturnType<typeof setTimeout>;
      reported?: boolean;
      stopped?: boolean;
    }
  >();
  /**
   * Workers whose task ended (done, reported at a background check, failed, paused at the usage limit or cancelled), with how,
   * and where the person's latest message to it stood then. Until the person writes to one or it's handed new work, what it
   * does next (a turn it starts by itself, an error) is still that task's, and
   * goes to the majordomo alone: see hears. Once they write, its turns are
   * theirs (their own Needs-you cards), and the majordomo hears of them too
   * while what it's on is in flight: see exchanged.
   */
  private ended = new Map<string, { personSaid: number; status: EndedStatus }>();
  /**
   * What the majordomo is being told of tasks that ended (by delegation), one for
   * each message, as a task can end twice (see finished): `read` once it reaches
   * it, and gone, with the news it holds, when the turn it started ends. Work on
   * them isn't over for the person until then (see workingOn): the majordomo may
   * follow it up.
   */
  private telling = new Set<Telling>();
  /** The last news sent to the majordomo didn't reach it. */
  private untold = false;
  /** News the person has been told the majordomo couldn't be told, where they need to know. */
  private saidUntold = new Set<string>();
  /**
   * Workers with no task open whose last turn left work running in the
   * background: the majordomo hears what they said once that ends, from the turn
   * they start about it, or if they start none, when the timer runs out, before
   * their next task (passOwed) or on the next start (passOwedBefore).
   */
  private owing = new Map<string, NodeJS.Timeout | undefined>();
  /**
   * In the majordomo's turn under way, as inFlightKey: what it last said the
   * person's latest message is about (about_issue), what else they said in it
   * is about (an ask_papa answer, a decision it closed), and the words it
   * closed decisions with, by what those were about. See checkInstructs.
   */
  private said: Said = nothingSaid();

  constructor(
    private readonly deps: {
      agents: AgentManager;
      repos: Repos;
      rooms: RoomRegistry;
      /**
       * Asks the person (Needs-you item + notification), about `rooms` if any;
       * resolves with the answer. `messageId`: the asking call's card in the chat.
       * `issues`: what answering it counts time on.
       */
      ask?: (
        agentId: string,
        question: string,
        options?: string[],
        rooms?: RoomTag[],
        messageId?: string,
        issues?: IssueRef[],
      ) => Promise<string>;
      /** Keeps the time per issue. */
      time?: TimeKeeper;
      /** Needs-you's decisions: what the majordomo's replies leave to the person. */
      decisions?: {
        /** The agent's reply under way leaves this to the person (NeedsYouService.decisionComing): its id. */
        coming: (agentId: string, d: Decision, by: AskedBy) => string;
        /** What it leaves to them so far (NeedsYouService.decisionsComing). */
        asking: (agentId: string) => Array<Decision & { id: string }>;
        /** Whether these messages of its own, or what's about this room, still leave any to them (NeedsYouService.hasDecisionComing). */
        hasComing: (agentId: string, by: { messageIds?: ReadonlySet<string>; roomId?: string }) => boolean;
        open: () => Array<NeedsYouItem & { kind: 'decision' }>;
        decided: (ids: string[], wroteAt: number) => void;
      };
      /** What a message in the agent's chat is about changed (publishLinks). */
      linked?: (agentId: string, messageId: string) => void;
      /** The default limit on issues in flight per room (the person's setting). */
      issueLimit?: () => number;
      /** Issues in flight, a queue or space for it may have changed. */
      changed?: () => void;
      /** The person or majordomo stopped counting something in flight: its agents may be spare now. */
      released?: () => void;
      /** A task closed: its agent may be spare now. */
      closed?: (agentId: string) => void;
      /** Queued work starts by itself once it can (the person's setting), instead of the majordomo asking. */
      autoStart?: () => boolean;
      /** Agents' dev servers, for the majordomo's dev-server tools. */
      devServers?: DevServerService;
      /** Background work still running was checked on, or stopped after a check. */
      longRunningChanged?: () => void;
      /** The engine's usage limits as last reported (the status bar's), for when a paused task carries on. */
      limits?: (engine: EngineId) => UsageLimit[];
      /** The issue's priority in Linear (1: Urgent), or null when Linear can't say. */
      priority?: (issueId: string) => Promise<number | null>;
      /** The issue's priority as Linear last told it, without asking, for checks that can't wait (blockedBy). */
      knownPriority?: (issueId: string) => number | null;
      /**
       * The issue as Linear has it now (description with Agent notes, related issues, comments, capped),
       * for a task's message; null when Linear can't say (signed out, the sign-in lapsed, failing).
       */
      issueBrief?: (issueId: string) => Promise<string | null>;
      /** A helper agent is brought in for urgent work when the crew has none free (the person's setting). */
      urgentHelpers?: () => boolean;
      /**
       * The threads (ME-224): where every question waits, and every message to
       * the person is placed. Lazy, as the service is made with peers from this one.
       */
      threads?: () => IThreadService;
      /** Tests shorten these. */
      checkEveryMs?: number;
      wakeMs?: number;
    },
  ) {
    this.watch = new BackgroundWatch({
      agents: deps.agents,
      checked: (work) => this.longRunning(work),
      changed: () => deps.longRunningChanged?.(),
      everyMs: () => this.checkEveryMs(),
    });
    deps.agents.onTurnEnd((agentId, result) => {
      if (agentId === deps.agents.lead()?.id) {
        this.said = nothingSaid();
        this.toldAll();
        // It's working: what couldn't reach it before may now.
        if (result === 'success') this.resendNews();
      }
      this.keptHelpers.delete(agentId);
      this.turnEnded(agentId, result);
      // Before queued work: a paused task waiting on its agent or its engine's cap goes first.
      this.resumePaused();
      // A turn freeing can make space on its engine for a queue's head.
      this.changed();
    });
    deps.agents.onBackgroundChange((agentId) => this.backgroundChanged(agentId));
    deps.agents.onBackgroundStopping((agentId, stopping) => {
      const held = this.holding.get(agentId);
      if (!held?.reported) return;
      held.stopped = true;
      // Still running: its end is still to be heard of.
      stopping.catch(() => (held.stopped = false));
    });
    deps.agents.onSessionError((agentId, message) => this.sessionFailed(agentId, message));
    deps.agents.onPermissionPrompt((p) => this.promptOpened(p));
  }

  tools(): AppTool[] {
    return [
      {
        name: 'list_rooms',
        description:
          'Lists the rooms: each is a git repo or a workspace folder, with the agents in it (helpers: each helper agent brought in for an urgent issue, and that issue), the issues in flight there (inFlight: each from its first plan or work there until issue_done or release_issue, and plans with no issue yet), the later steps of each the person has approved ahead (approved: like {"GRN-42": ["merge"]}; see decided), its limit on them (limit, null for none) and how many wait in its queue (queued).',
        input: {},
        run: async () => json(this.listRooms()),
      },
      {
        name: 'list_queue',
        description:
          "Lists the plans and work waiting in each room's queue for space under its limit on issues in flight, in order, with each room's issues in flight.",
        input: {},
        run: async () => json(this.listQueue()),
      },
      {
        name: 'start_queued',
        description:
          "Starts queued work now, as it was handed out: a queued plan asks for plans as plan does, anything else hands it out as delegate does. Only when the person says so in chat. It refuses while the room is full, unless force is set (only when the person asks in chat to start it anyway, over the room's limit, never over an engine's cap) or its issue is Urgent in Linear. Replies as plan or delegate would.",
        input: {
          queuedId: z.string().min(1).max(100).describe('From list_queue.'),
          force: z
            .boolean()
            .optional()
            .describe('Start it anyway in a full room: only when the person asks for that in chat.'),
        },
        run: async (a, call) =>
          this.startQueued(String(a.queuedId), { by: 'majordomo', anyway: a.force === true, call }),
      },
      {
        name: 'move_queued',
        description: "Moves queued work one place up or down in its room's queue, when the person asks.",
        input: {
          queuedId: z.string().min(1).max(100).describe('From list_queue.'),
          direction: z.enum(['up', 'down']),
        },
        run: async (a, call) => {
          const q = this.moveQueued(String(a.queuedId), a.direction === 'up' ? -1 : 1);
          this.aboutQueued(call, q);
          return `${this.queuedName(q)} is now #${q.position} in its room's queue.`;
        },
      },
      {
        name: 'release_issue',
        description:
          "Stops counting an issue toward its room's limit on issues in flight, when the person says it was abandoned (not done: for that, use issue_done). It counts again if it's handed out again. For a plan with no issue, give delegationId (any of its plan's delegations, as list_rooms shows) instead: it stops counting for good.",
        input: {
          issueId: z.string().min(1).max(40).optional().describe('Like GRN-42.'),
          delegationId: z.string().min(1).max(100).optional().describe('For a plan with no issue.'),
        },
        run: async (a, call) => {
          if (!a.issueId && !a.delegationId) {
            throw new Error('Give issueId, or delegationId for a plan with no issue.');
          }
          return this.release(
            a.issueId ? { issueId: String(a.issueId) } : { delegationId: String(a.delegationId) },
            'majordomo',
            call,
          );
        },
      },
      {
        name: 'drop_queued',
        description: "Drops queued work, when the person says they don't want it any more.",
        input: { queuedId: z.string().min(1).max(100).describe('From list_queue.') },
        run: async (a, call) => this.dropQueued(String(a.queuedId), 'majordomo', call),
      },
      {
        name: 'list_agents',
        description:
          'Lists the agents (not you) with their room, engine, status, git branch, the start of the last task you gave them (task), its delegation id while it runs (runningDelegationId, for check and collect), the delegation id of its paused task and when that carries on by itself (pausedDelegationId, resumesAt: see pause_task, resume_task), what it runs in the background (background: while its status is waiting_background, it waits on that; stop_background stops it), any tool permission prompts waiting on an answer (permissionPrompts), and whether it gets no tasks because its last few failed (blocked; see release_tasks). Also lists the engines agents can run on and whether each is ready.',
        input: {},
        run: async () => json({ agents: this.listAgents(), engines: this.deps.agents.engines() }),
      },
      {
        name: 'plan',
        description:
          "Asks for plans before any work: a Claude agent and an Antigravity agent in `room` each plan the task separately: free agents of the room's crew (see delegate). You get one message when both are in; compare them for the person. Nothing is changed while planning. Planning starts the issue: it counts toward the room's limit on issues in flight from now (both planners as one), and so does a plan with no issue until work on it names one. A plan on a new issue (or with no issue) for a room that's full is queued instead, unless the issue is Urgent in Linear: the reply says which.",
        input: {
          task: z.string().min(1).max(20_000).describe('What to plan, with enough context to do it alone.'),
          room: z.string().max(200).describe('Room id or name.'),
          issue: issueInput,
        },
        run: async (a, call) => this.plan(a as Parameters<LeadService['plan']>[0], { call }),
      },
      {
        name: 'delegate',
        description:
          "Hands a task to an agent. `phase: 'ask'` asks it a question about its room, to answer without changing anything (any engine, no issue; never counted toward a room's limit or queued). `phase: 'plan'` asks it to plan (any engine), or asks the agent that planned a question about its plan: it joins that plan. `phase: 'work'` (the default) has it do the work: Claude agents only, and only after the person has replied to the issue's latest plan (for work with no issue, the agent's own latest plan), or with `direct: true` for a short, direct command from the person. Any Claude agent in the room may do it: the agent that planned it has the plan, so give it that one (or just `room`, which picks it first) if it's free; any other needs the chosen plan in full in `task`. Give `agent` to use an existing one in its own room, or just `room` to have the app pick a free agent of that room's crew: one already on the issue's branch or that worked on the issue first. Each room keeps a crew of a Claude agent per issue it may have in flight and one Antigravity agent; the app makes a new one only while the crew is short, and refuses if none is free: wait, or ask the person whether to add one. For an issue that's Urgent in Linear it brings in a helper agent instead, outside the crew (if the person's setting allows): it takes tasks on that issue only, and is archived once the issue is done or released. Pass `name` (with `room`) to make a new agent anyway: only when the person asks for one. Agents stay in the room they were created in and never move: for another room, use an agent there or create one, and put what it needs to know in `task` (read_chat shows what was said in another agent's chat). Answering the person, give it only the part of their message about its own issue; it's refused for an issue with an open decision until about_issue, decided or ask_papa says their words are about it. Returns a delegation id. You get a message when the agent finishes. A plan or work on a new issue (or a plan with no issue) for a room that's full (its limit on issues in flight) is queued instead, unless the issue is Urgent in Linear (never over an engine's cap, though): the reply says which. A plan with no issue to an agent whose last plan had none counts as that plan; once the person replied to it, name the issue on the follow-up plan or work, and it counts as that issue from then.",
        input: {
          task: z.string().min(1).max(20_000).describe('What to do, with enough context to do it alone.'),
          room: z.string().max(200).optional().describe('Room id or name.'),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
          name: z
            .string()
            .max(80)
            .optional()
            .describe(
              'Makes a new agent with this name: only when the person asks for one. Names are never reused: it must be one no agent has had.',
            ),
          engine: z
            .enum(AVAILABLE_ENGINES)
            .optional()
            .describe(
              'Engine for a new agent. Default claude. Pick another only when the person asks for it.',
            ),
          phase: z.enum(['ask', 'plan', 'work']).optional().describe("Default 'work'."),
          issue: issueInput,
          direct: z
            .boolean()
            .optional()
            .describe('Work without a plan: only for a short, direct command from the person.'),
        },
        run: async (a, call) => this.delegate(a as unknown as DelegateArgs, call),
      },
      {
        name: 'check',
        description:
          "A delegation's status, the agent's latest reply, and any tool permission prompts it waits on.",
        input: { delegationId: z.string().min(1).max(100) },
        run: async (a, call) => {
          this.aboutDelegation(call, String(a.delegationId));
          return json(this.check(String(a.delegationId)));
        },
      },
      {
        name: 'collect',
        description:
          "A delegation's agent's branch, worktree and any files it left uncommitted, and its final answer if you haven't had it in a report. With full: true, the answer even if you have (for one the report says was cut).",
        input: { delegationId: z.string().min(1).max(100), full: z.boolean().optional() },
        run: async (a, call) => {
          this.aboutDelegation(call, String(a.delegationId));
          return json(await this.collect(String(a.delegationId), { full: a.full === true }));
        },
      },
      {
        name: 'read_chat',
        description:
          "Reads an agent's chat as it is stored, with what the person wrote to it directly, without changing it or disturbing the agent. agent: any agent's id or name, archived ones too (a name in use by a live agent means that one; search without agent gives each match's agentId), or \"majordomo\" for your own chat from earlier sessions. Gives its latest entries, oldest first; before (the older cursor it returns) pages further back. Tool calls between messages are folded into one line unless tools is true. Long messages are cut: message (an entry's id) reads one whole, and a tool call with its input (tools: true gives each call in a folded line its own id). search finds text written in the agent's chat (not the app's own labels, like failed), or in every chat without agent, newest first (before pages these too). Read it rather than ask an agent to repeat itself.",
        input: {
          agent: z.string().max(200).optional().describe('Agent id or name, or "majordomo".'),
          search: z.string().max(200).optional().describe('Text to find, in any case.'),
          before: z.string().max(100).optional().describe('The older cursor from the last read or search.'),
          message: z.string().max(100).optional().describe("An entry's id, to read it whole (with agent)."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(MAX_LIMIT)
            .optional()
            .describe(`Entries at most. Default ${DEFAULT_LIMIT}.`),
          tools: z.boolean().optional().describe('Each tool call on a line of its own.'),
        },
        run: async (a) => json(this.readChat(a as ReadChatArgs)),
      },
      {
        name: 'cancel',
        description:
          "Interrupts the agent working on a delegation and marks it cancelled, stopping its background work too; a paused one just won't carry on. Give delegationId, or agent for that agent's running or paused task.",
        input: {
          delegationId: z.string().min(1).max(100).optional(),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
        },
        run: async (a, call) =>
          this.cancel(this.delegationArg(a, call, (w) => this.pausedTaskOf(w.id) ?? this.runningTaskOf(w))),
      },
      {
        name: 'pause_task',
        description:
          "Pauses an agent's running task until its engine's usage limit resets, when the person asks (to save the limit for something else, say). It's interrupted, stopping its background work, and carries on by itself then, with the same agent on the same branch; you get a message when it does. A task stopped by the usage limit is paused this way by itself. Give delegationId, or agent for that agent's running task.",
        input: {
          delegationId: z.string().min(1).max(100).optional(),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
        },
        run: async (a, call) => this.pause(this.delegationArg(a, call, (w) => this.runningTaskOf(w))),
      },
      {
        name: 'resume_task',
        description:
          "Has a paused task carry on now instead of when its usage limit resets, only when the person asks. Within its engine's cap. Give delegationId, or agent for that agent's paused task.",
        input: {
          delegationId: z.string().min(1).max(100).optional(),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
        },
        run: async (a, call) =>
          this.resumeNow(this.delegationArg(a, call, (w) => this.requirePausedTaskOf(w))),
      },
      {
        name: 'add_to_task',
        description:
          "Adds to the task an agent is working on (a correction or something the person said since), without stopping it: it reads the message as it works. Give delegationId, or agent for that agent's running task. Give it only the part of the person's message about its own issue. Only while the task runs; for a task that ended, delegate again.",
        input: {
          delegationId: z.string().min(1).max(100).optional(),
          agent: z.string().max(200).optional().describe('Agent id or name.'),
          text: z.string().min(1).max(20_000).describe('What to add, as you would say it to the agent.'),
        },
        run: async (a, call) => {
          let d: Delegation;
          if (a.delegationId) {
            this.aboutDelegation(call, String(a.delegationId));
            const found = this.deps.repos.delegations.get(String(a.delegationId));
            if (!found) throw new Error(`No delegation ${String(a.delegationId)}.`);
            if (found.status !== 'running')
              throw new Error(`Delegation ${found.id} isn't running (it's ${found.status}).`);
            d = found;
          } else {
            if (!a.agent) throw new Error('Give delegationId, or agent.');
            const worker = this.findWorker(String(a.agent));
            call.about({ agentIds: [worker.id] });
            d = this.runningTaskOf(worker);
          }
          const worker = this.deps.agents.get(d.workerAgentId);
          if (!worker) throw new Error(`Delegation ${d.id}'s agent is gone.`);
          this.checkInstructs(d, worker.id, String(a.text));
          await this.deps.agents.send(worker.id, String(a.text), { from: MAJORDOMO_NAME });
          // The task can end while this is sent: then the agent reads it as a turn of its own.
          if (this.deps.repos.delegations.get(d.id)?.status !== 'running')
            return `${worker.name}'s task (delegation ${d.id}) ended as this was sent: it reads it as a new turn, not part of the task.`;
          return `Added to ${worker.name}'s task (delegation ${d.id}).`;
        },
      },
      {
        name: 'release_tasks',
        description: `Lets go of an agent's failed tasks, when the person says to: an agent that ${BLOCKED_WHY} gets no new ones (list_agents shows it as blocked). ${UNBLOCK_HOW} Only when the person asks; it doesn't change the tasks' results.`,
        input: { agent: z.string().max(200).describe('Agent id or name.') },
        run: async (a, call) => {
          const worker = this.findWorker(String(a.agent));
          call.about({ agentIds: [worker.id] });
          return this.releaseTasks(worker.id, 'majordomo');
        },
      },
      {
        name: 'stop_background',
        description:
          'Stops the work an agent runs in the background (a long command, a watcher), with or without a task running. A task waiting on that work then ends as the agent picks up, or as it is.',
        input: { agent: z.string().max(200).describe('Agent id or name.') },
        run: async (a, call) => {
          const worker = this.findWorker(String(a.agent));
          call.about({ agentIds: [worker.id] });
          const stopped = await this.deps.agents.stopBackground(worker.id);
          return stopped.length
            ? `Stopped ${worker.name}'s background work: ${stopped.join('; ')}.`
            : `${worker.name} runs nothing in the background.`;
        },
      },
      ...this.devServerTools(),
      {
        name: 'about_issue',
        description:
          "Says what the person's latest message is about, so the time they spent on it counts there. Call it for every message of theirs, before anything else: with the Linear issues it's about (look them up with get_issue first), the clients when it's about a client's work but no issue (that's the client's Business Operations), or none: true when it's about neither (their own Business Operations). About several, name them all: they share the time evenly. What you name replaces what the app would work out itself (from plan and delegate with issue, or a decision it answers). It also matches the message to what you told them before, so your chat dims only what it replies to: decisions, the open ones (list_decisions) it answers or replies to, each of them and no others, whether or not it settles them; rooms, when it's about a room and none of its issues there. Your earlier news about the rooms of those issues and decisions dims, and the decisions you name no longer show as waiting on them. If you can't tell what it's about, or which decision, give only unclear: true (not none) and ask them: nothing dims then. Calling it again replaces what you said it replies to, but the issues and clients you named still share its time. With message, it's about an earlier message of theirs the app asked you about.",
        input: {
          issues: z.array(issueInput.unwrap()).max(20).optional(),
          clients: z
            .array(z.string().trim().min(1).max(200))
            .max(10)
            .optional()
            .describe(
              'Client names, as Linear names their initiatives. A client needs no room here. The same name every time.',
            ),
          none: z.boolean().optional().describe("It's about no issue and no client."),
          unclear: z.boolean().optional().describe("You can't tell what it's about, so you'll ask."),
          decisions: z
            .array(z.string().min(1).max(100))
            .max(20)
            .optional()
            .describe(
              'Ids of the open decisions (list_decisions) it answers or replies to. Not for an answer from a Needs-you card: that already counts for its own.',
            ),
          rooms: z
            .array(z.string().min(1).max(200))
            .max(10)
            .optional()
            .describe("Rooms (by name or id) it's about, besides those of its issues and decisions."),
          message: z
            .string()
            .min(1)
            .max(100)
            .optional()
            .describe('Only for a message the app asked you about: its id. Leave it out for the latest one.'),
        },
        run: async (a) => {
          const clients = (a.clients as string[] | undefined) ?? [];
          const none = a.none === true;
          const rooms = ((a.rooms as string[] | undefined) ?? []).map((r) => this.findRoom(r));
          const m = this.personsMessage(a.message as string | undefined);
          if (a.unclear === true) {
            if (
              none ||
              [a.issues, a.clients, a.rooms, a.decisions].some((x) => (x as unknown[] | undefined)?.length)
            )
              throw new Error('Give unclear on its own, or what the message is about. Nothing was noted.');
            if (m) this.linkAbout(m, null);
            return "Noted: it isn't clear what the person's message is about, so it dims nothing. Ask them, and instruct no agent from it.";
          }
          const ds = this.repliedTo(m, [...new Set((a.decisions as string[] | undefined) ?? [])]);
          // A message about a decision is about its issue.
          const issues = [
            ...new Map(
              [...((a.issues as IssueRef[] | undefined) ?? []), ...ds.flatMap((d) => d.issue ?? [])].map(
                (i) => [i.id, i],
              ),
            ).values(),
          ];
          // First, as it refuses one that says nothing.
          this.requireTime().saysAbout({ issues, clients, none, messageId: a.message as string | undefined });
          const open = m ? this.linkAbout(m, { issues, rooms, decisions: ds }) : [];
          const what = [
            ...issues.map((i) => i.id),
            ...clients.map((c) => `${c}'s Business Operations`),
            ...(none ? ['no issue or client'] : []),
          ];
          return [
            `Noted: the person's message is about ${what.join(', ')}.`,
            ...(ds.length
              ? [`It replies to ${ds.map((d) => `"${clip(d.question, 120)}"`).join(', ')}.`]
              : []),
            ...(open.length
              ? [
                  `Still waiting on them there: ${open.map((d) => `decision ${d.id} ("${clip(d.question, 120)}")`).join(', ')}. If it replies to any of these, call this again with them in decisions; close what it settles with decided.`,
                ]
              : []),
          ].join(' ');
        },
      },
      {
        name: 'issue_done',
        description:
          "The Linear issue is done: when you've set it to its team's completed status, or the person says it's done. The app closes its time and returns what to log to Harvest. Work on it after this (rework) is kept and logged separately.",
        input: { issueId: z.string().min(1).max(40).describe('Like GRN-42.') },
        run: async (a) => this.requireTime().done(String(a.issueId), 'majordomo'),
      },
      {
        name: 'ask_papa',
        description:
          'Asks the person a question and waits for the answer. They get a notification, so use it when you need a decision to go on, for example mid-way through a goal. Only for that: any other question goes in tell_papa with a decision. Offer short options when the choice is clear. Their answer is their own words: it may also settle open decisions (list_decisions), as a chat message can; close those with decided. It counts as being about the rooms you give.',
        input: {
          question: z.string().min(1).max(2_000),
          options: z.array(z.string().min(1).max(200)).max(6).optional().describe('Choices to offer.'),
          rooms: z
            .array(z.string().min(1).max(200))
            .max(10)
            .optional()
            .describe('Rooms (by name or id) the question is about: they show it waits on the person.'),
          issues: z
            .array(issueInput.unwrap())
            .max(20)
            .optional()
            .describe('The Linear issues it is about: the time the person spends answering counts on them.'),
        },
        run: async (a, call) => {
          const lead = this.deps.agents.lead();
          if (!lead || !this.deps.ask)
            throw new Error("Can't reach the person from here: ask with tell_papa and a decision instead.");
          const rooms = ((a.rooms as string[] | undefined) ?? []).map((r) => this.findRoom(r));
          if (rooms.length) call.about({ roomIds: rooms.map((r) => r.id) });
          // Its card, so Needs-you can show the question in the chat.
          const card = call.toolUseId ? await this.deps.agents.toolStarted(call.toolUseId) : undefined;
          const answer = await this.deps.ask(
            lead.id,
            String(a.question),
            a.options as string[] | undefined,
            rooms.map(tagOf),
            card?.id,
            a.issues as IssueRef[] | undefined,
          );
          for (const i of (a.issues as IssueRef[] | undefined) ?? []) this.said.also.add(i.id);
          return `The person answered: ${answer}`;
        },
      },
      ...this.decisionTools(),
      {
        name: 'answer_permission',
        description:
          "Answers a tool permission prompt for the person, on work you handed out to an agent in auto mode (list_agents and check show open prompts, with the auto-mode classifier's reason; onlyThePerson says why one isn't yours to answer). Allow only what is clearly part of the task the person gave; deny, or leave it to the person, when it's risky, irreversible or outside it. It refuses plans (an agent asking to go ahead with its plan, or a planner's tools), agents only answering a question (phase: 'ask'), agents' questions to the person (see pass_on_answer), the person's own ask rules, Linear and Harvest actions, and agents set to ask the person. The agent's chat notes that you answered.",
        input: {
          requestId: z.string().min(1).max(100).describe('From the prompt in list_agents or check.'),
          allow: z.boolean(),
          reason: z.string().max(500).optional().describe('Why, for the agent and the person.'),
        },
        run: async (a, call) => {
          const requestId = String(a.requestId);
          const open = this.deps.agents.openPermissions().find((p) => p.requestId === requestId);
          if (open) this.aboutAgent(call, open.agentId);
          if (open?.questions) {
            throw new Error(
              "That's a question for the person: pass their answer on with pass_on_answer if they gave it to you, or leave it to them.",
            );
          }
          const notYours = open && this.notYours(open);
          // Denying a planner's (or answerer's) tool keeps it read-only; anything else not yours is the person's call.
          if (
            notYours &&
            !(a.allow === false && this.readOnly(open.agentId) && !this.deps.agents.onlyThePerson(open))
          ) {
            throw new Error(`${notYours}: leave it to them.`);
          }
          const p = this.deps.agents.answerPermissionForPerson(
            requestId,
            Boolean(a.allow),
            a.reason as string | undefined,
          );
          return `${a.allow ? 'Allowed' : 'Denied'} ${p.agentName}'s ${p.tool}.`;
        },
      },
      {
        name: 'pass_on_answer',
        description:
          "Passes the person's answer on to an agent's questions (list_agents and check show them, with their options), when the person gave you that answer in chat. Never answer from your own judgment: if they haven't said, tell them the agent is waiting. quote: the person's own words, word for word, from one message they sent you, from the one that led to the agent's task (or to its question, for an agent not on a task) on; it must contain every answer. Each answer is the label of one of the question's options (several joined with \", \" where it allows more than one), or else the person's own words. The agent's chat shows the quote.",
        input: {
          requestId: z.string().min(1).max(100).describe('From the question in list_agents or check.'),
          answers: z
            .array(z.string().min(1).max(2_000))
            .min(1)
            .max(10)
            .describe('One per question, in the order asked.'),
          quote: z
            .string()
            .min(1)
            .max(2_000)
            .describe("The person's words that give the answer, word for word."),
        },
        run: async (a, call) => {
          const requestId = String(a.requestId);
          const open = this.deps.agents.openPermissions().find((p) => p.requestId === requestId);
          if (open) this.aboutAgent(call, open.agentId);
          const p = this.passOnAnswer(requestId, a.answers as string[], String(a.quote));
          return `Passed the person's answer on to ${p.agentName}.`;
        },
      },
    ];
  }

  /** The agent's task under way, if it has one. */
  private runningDelegation(agentId: string): Delegation | undefined {
    return this.deps.repos.delegations.list({ workerAgentId: agentId, status: 'running' })[0];
  }

  /**
   * Answers an agent's questions with what the person told the majordomo, so
   * only the person's answer gets through. The quote must be in what the
   * person wrote the majordomo (a message, or an ask_papa answer), word for
   * word, from the one that led to the agent's task (or question) on; each
   * answer, an option's label too, must be in the quote.
   */
  private passOnAnswer(requestId: string, answers: string[], quote: string): OpenPermission {
    const { agents } = this.deps;
    const p = agents.openPermissions().find((o) => o.requestId === requestId);
    if (!p) throw new Error('That question is no longer open. list_agents shows the open ones.');
    const questions = p.questions;
    const task = this.runningDelegation(p.agentId);
    if (questions && task) this.checkInstructs(task, task.workerAgentId, quote);
    if (!questions)
      throw new Error(`That's ${p.agentName}'s ${p.tool} prompt, not a question: see answer_permission.`);
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo to have heard the person.');
    if (p.agentId === lead.id) throw new Error('That question is your own, and only the person answers it.');
    const since = task?.createdAt ?? p.openedAt;
    const theirs = this.theirMessages(lead.id);
    const after = theirs.findIndex((m) => m.createdAt >= since);
    // From the person's last message before the task (or question): it's what led to it, and may answer it.
    const start = Math.max(0, (after === -1 ? theirs.length : after) - 1);
    const quoted = wordsOf(quote);
    if (!quotedFrom(theirs.slice(start), quote)) {
      throw new Error(
        `The person didn't write "${clip(quote.trim(), 200)}" to you, word for word, since the message that led to ${p.agentName}'s task: ask them, or tell them it's waiting.`,
      );
    }
    // Each answer has to be in the quote, so the quote is what answers it.
    answers.forEach((answer, i) => {
      const q = questions[i];
      // Several choices may mix options with the person's words: each is checked.
      const parts = q?.multiSelect ? answer.split(',') : [answer];
      const inQuote = (t: string) => !!wordsOf(t) && quoted.includes(wordsOf(t));
      if (q && !inQuote(answer) && !parts.every(inQuote)) {
        throw new Error(
          `"${clip(answer.trim(), 200)}" isn't in your quote: quote the person's words that give each answer (an option's label, or their own words).`,
        );
      }
    });
    return agents.answerQuestion(requestId, answers, { quote });
  }

  /**
   * What the person wrote the majordomo, oldest first (not reports, nor the app's messages): their messages, and
   * their answers to its ask_papa questions (each as of when they answered),
   * which are their own words to it as much as a message is.
   */
  private theirMessages(leadId: string): ChatMessage[] {
    const said = this.deps.agents.messages(leadId).filter((m) => m.body.type === 'user' && !m.body.from);
    const answered: ChatMessage[] = this.deps.repos.needsYou.answered(leadId).map((q) => ({
      id: q.id,
      agentId: leadId,
      role: 'user',
      body: { type: 'user', text: q.answer },
      createdAt: q.resolvedAt,
    }));
    return [...said, ...answered].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** What the person wrote to agents on what the decision is about, oldest first, as NeedsYouService linked it. */
  private toAgentsAbout(decisionId: string): ChatMessage[] {
    const lead = this.deps.agents.lead();
    return this.deps.repos.links
      .thread(decisionId)
      .filter((m) => m.agentId !== lead?.id && m.body.type === 'user' && !m.body.from);
  }

  /**
   * As the majordomo's turn is about to end (the engine's Stop hook, on every
   * turn, quiet ones too): what to send it back with, if its reply or a
   * tell_papa with no decision asks the person something while it opened no
   * decision of its own this turn (tell_papa with one, or asking an open one
   * again), so the question may be on no Needs-you card. Those the app marks
   * (plans compared, queued work, an agent's question) and ones open from
   * before ask something else, so they don't count; nor does an ask_papa
   * question: it's answered by now. One exception: a tell_papa with no
   * decision about a room the app marks one for this turn is what that card
   * points at (plans compared, told with no decision as asked), so its
   * question is on it: the last such tell_papa about the room only, as the
   * card links just that one. Once a turn: if it still opens none, the turn ends.
   * `lastText`: the reply's last words, which may not be saved yet.
   */
  stopCheck(lastText?: string): string | undefined {
    const { agents, repos, decisions } = this.deps;
    const lead = agents.lead();
    if (!lead || !decisions || this.said.sentBack) return undefined;
    const reply = repos.messages
      .thisTurn(lead.id)
      .flatMap((m) => (m.body.type === 'assistant' && !this.said.told.has(m.id) ? [m.body.text] : []));
    // The card links only the last of them about its room (NeedsYouService's aboutRoom), so only that one is on it.
    const unasked = this.said.undecided.filter(
      ({ roomId }, i, all) =>
        !roomId ||
        all.findLastIndex((u) => u.roomId === roomId) !== i ||
        !decisions.hasComing(lead.id, { roomId }),
    );
    const words = [...reply, ...(lastText ? [lastText] : []), ...unasked.map((u) => u.text)];
    if (!words.some(asksPerson) || decisions.hasComing(lead.id, { messageIds: this.said.told }))
      return undefined;
    this.said.sentBack = true;
    return ASK_ON_A_CARD;
  }

  /** For the majordomo: telling the person about a room, what that leaves to them, and passing on their decisions. */
  private decisionTools(): AppTool[] {
    const decisions = this.deps.decisions;
    return [
      {
        name: 'tell_papa',
        description:
          "Tells the person something, as your own message in the chat: each room's news (a report on its work, plans compared, a question about it) in its own call, one room per call, labelled with that room and shown on its page as its latest message. Don't repeat it in your reply. Every question for the person goes in a call with a decision (or to ask_papa, when you can't go on until they answer), never only in your reply or a call with none, which put it on no card: one about no room goes in a call without a room. decision: what it leaves the person to decide (a question at the end of a report, options, an approval), so it's listed in Needs-you, where they can answer it, and the room shows it waits on them, until they decide (close it with decided once their words settle it; an answer in chat may settle several at once). Asking again about one still open, or adding to it (an answer to their question about it, another choice on it, the links you promised), updates it: give its id as updates, with the question as it now stands, and its card stays one. Plans you compare, and queued work the app asks about, are marked already: give those no decision. Not for ask_papa's questions.",
        input: {
          text: z
            .string()
            .min(1)
            .max(20_000)
            .describe('The message, in Markdown, as you would write a reply.'),
          room: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe('Name or id of the room it is about; leave out for none.'),
          decision: z
            .object({
              question: z.string().min(1).max(300).describe('What the person decides, in one line.'),
              issueId: z
                .string()
                .min(1)
                .max(40)
                .optional()
                .describe(
                  'The issue it is about, in flight or queued in that room, like GRN-42. It also closes once that is done, released or dropped from the queue, but not when more work on it is handed out.',
                ),
              updates: z
                .string()
                .min(1)
                .max(100)
                .optional()
                .describe('The id of the open decision (list_decisions) this asks again, in its room.'),
              queuedId: z
                .string()
                .min(1)
                .max(100)
                .optional()
                .describe(
                  "Only with updates: the queued work this now asks to start (its queued id), in place of the app's own ask for it.",
                ),
              separate: z
                .boolean()
                .optional()
                .describe(
                  'It is another question than the open ones in its room that may be the same (on its issue, or either on none): the person could answer it fully without them, and it repeats no part of them. Not with updates.',
                ),
            })
            .optional(),
        },
        run: async (a, call) => {
          const lead = this.deps.agents.lead();
          if (!lead) throw new Error('There is no majordomo.');
          const room = a.room ? this.findRoom(String(a.room)) : undefined;
          if (room) call.about({ roomIds: [room.id] });
          const decision = a.decision as AskedInChat | undefined;
          if (decision && !decisions)
            throw new Error("Decisions can't be kept here: ask with ask_papa instead.");
          const asks = decision && this.decisionToAsk(lead.id, decision, room);
          // After the text the reply had before this call, so the chat keeps the order it was written in.
          if (call.toolUseId) await this.deps.agents.toolStarted(call.toolUseId);
          const message = this.deps.agents.tell(lead.id, String(a.text), room?.id);
          this.said.told.add(message.id);
          if (!asks) this.said.undecided.push({ text: String(a.text), roomId: room?.id });
          const id =
            asks && decisions?.coming(lead.id, asks, { messageId: message.id, updates: decision.updates });
          const where = room ? ` about ${room.name}` : '';
          return id
            ? `Shown to the person${where}. Once your reply ends, ${room ? `${room.name} waits` : 'it waits'} on their decision (${id}).`
            : `Shown to the person${where}.`;
        },
      },
      ...(decisions ? this.decisionsKept(decisions) : []),
    ];
  }

  /** Listing and closing the decisions waiting on the person. */
  private decisionsKept(decisions: NonNullable<LeadService['deps']['decisions']>): AppTool[] {
    return [
      {
        name: 'list_decisions',
        description:
          "Lists the decisions waiting on the person (tell_papa's, plans to choose from, queued work to start), with each one's room, when it was last asked, and when the person last replied to it since, if they did (repliedAt: from its card, or as you said with about_issue). When the person writes, check which of these their words are about and which they settle: one message can settle several, across rooms, or none. An answer from a Needs-you card is for that card's decision only.",
        input: {},
        run: async () => {
          const lead = this.deps.agents.lead();
          const open = decisions.open();
          const { links } = this.deps.repos;
          const replied = links.answeredAt();
          const shown = (i: Decision & { id: string }) => ({
            decisionId: i.id,
            room: i.room?.name ?? null,
            question: i.question,
            issue: i.issue?.id ?? null,
          });
          const coming = (lead ? decisions.asking(lead.id) : []).filter(
            (c) => !open.some((i) => i.id === c.id),
          );
          if (!open.length && !coming.length) return 'Nothing waits on a decision.';
          return JSON.stringify([
            ...open.map((i) => ({
              ...shown(i),
              askedAt: iso(this.askedAt(i)),
              ...(replied.has(i.id) ? { repliedAt: iso(replied.get(i.id)!) } : {}),
            })),
            ...coming.map((c) => ({ ...shown(c), askedAt: 'once this reply ends' })),
          ]);
        },
      },
      {
        name: 'decided',
        description:
          "Closes decisions (list_decisions) the person has made, in chat or from Needs-you. Never from your own judgment. However the person answers is up to them: work out which open decisions their words settle. One message may settle several (across rooms), part of one, or none: close only those it settles, all with one call if one quote settles them, and leave the rest open. quote: the person's own words, word for word, from one message they wrote you (or one ask_papa answer) after the reply that asked it ended, or one they wrote to the agent on the decision's issue after it asked (as its message to you quotes it), that make the decision (not the app's note of which decision an answer is to). An answer from a Needs-you card answers that card's decision only: it can't close another. approves: the later steps of each decision's issue the person approved ahead with these words (like \"merge it when CI passes\"), each named in the quote or the decision's question; each decision needs an issue in flight (tell_papa's issueId). list_rooms shows them until the issue is done or released: go ahead with those steps without asking again.",
        input: {
          decisionIds: z.array(z.string().min(1).max(100)).min(1).max(20),
          quote: z.string().min(1).max(2_000).describe("The person's words that decide them, word for word."),
          approves: z
            .array(z.enum(APPROVAL_STEPS))
            .max(APPROVAL_STEPS.length)
            .optional()
            .describe(
              "Steps of the decisions' issues the person approved ahead, only when their words say so.",
            ),
        },
        run: async (a, call) => {
          const lead = this.deps.agents.lead();
          const open = decisions.open();
          const ids = [...new Set(a.decisionIds as string[])];
          // What an agent asked that this reply is still to ask: their words to the agent can answer it first.
          const early = (lead ? decisions.asking(lead.id) : []).filter(
            (c) => ids.includes(c.id) && !open.some((i) => i.id === c.id),
          );
          const gone = ids.filter((id) => ![...open, ...early].some((i) => i.id === id));
          if (!lead || gone.length)
            throw new Error(
              `${gone.length > 1 ? 'Those decisions are' : 'That decision is'} no longer open (${gone.join(', ')}): list_decisions shows the open ones. Nothing was closed.`,
            );
          const ds = open.filter((i) => ids.includes(i.id));
          const roomIds = [...new Set(ds.flatMap((d) => (d.room ? [d.room.id] : [])))];
          if (roomIds.length) call.about({ roomIds });
          const quote = String(a.quote);
          const unanswered = early.find((c) => !quotedFrom(this.wroteSince(c.id), quote));
          if (unanswered)
            throw new Error(
              `"${clip(unanswered.question, 120)}" is asked only once this reply ends, and the person hasn't written "${clip(quote.trim(), 200)}", word for word, to the agent since it asked. Nothing was closed.`,
            );
          const approves = [...new Set((a.approves as ApprovalStep[] | undefined) ?? [])];
          if (approves.length) {
            if (early[0])
              throw new Error(
                `"${clip(early[0].question, 120)}" hasn't been asked yet, so it can't approve steps: leave out approves. Nothing was closed.`,
              );
            // Approvals are listed only while the issue is in flight in its room (list_rooms), from when it started.
            const bare = ds.find((d) => !d.issue || !d.room || !this.inFlightIn(d.room.id).has(d.issue.id));
            if (bare)
              throw new Error(
                `"${clip(bare.question, 120)}" isn't about an issue in flight, so it can't approve its steps: leave out approves, or ask again with tell_papa's issueId. Nothing was closed.`,
              );
            // Only a sanity check that the words are about that step: the majordomo still reads them.
            for (const d of ds) {
              const unnamed = approves.filter(
                (s) => !STEP_NAMED[s].test(quote) && !STEP_NAMED[s].test(d.question),
              );
              if (unnamed.length)
                throw new Error(
                  `Neither the person's words nor "${clip(d.question, 120)}" name ${unnamed.join(' or ')}: only approve what they approved. Nothing was closed.`,
                );
            }
          }
          const toLead = this.theirMessages(lead.id);
          const answers = (m: ChatMessage) => this.deps.repos.links.answering(m.id);
          const found = ds.map((d) => {
            const theirs = [...this.toAgentsAbout(d.id), ...toLead];
            // Written after it was asked: one typed while the reply was still being written doesn't count.
            const after = theirs.filter((m) => this.sinceAsked(m, d));
            // A Needs-you answer goes with its own card's decision only.
            const m = after.findLast((x) => (!answers(x) || answers(x) === d.id) && quotedFrom([x], quote));
            if (m) return { d, m };
            const other = after.findLast((x) => quotedFrom([x], quote));
            const otherQ = other && answeredQuestion(this.deps.repos, other.id);
            throw new Error(
              otherQ
                ? `"${clip(quote.trim(), 200)}" is the person's answer from Needs-you to "${clip(otherQ, 120)}": it answers only that decision, not "${clip(d.question, 120)}", which still waits on them. Nothing was closed.`
                : `The person didn't write "${clip(quote.trim(), 200)}" to you, word for word, since you asked "${clip(d.question, 120)}": it still waits on them. Nothing was closed.`,
            );
          });
          // Before closing: the approval holds even if closing fails partway.
          if (approves.length)
            this.deps.repos.approvals.add(
              found.flatMap(({ d, m }) =>
                approves.map((step) => ({
                  step,
                  decisionId: d.id,
                  messageId: m.id,
                })),
              ),
              Date.now(),
            );
          for (const { d, m } of found) this.deps.repos.links.add(m.id, 'settles', { decisionId: d.id });
          this.heard([...ds, ...early], quote);
          decisions.decided(ids, Math.min(...found.map(({ m }) => writtenAt(m))));
          // Not what this reply asks anew, or what an agent has asked since that it's still to read,
          // even word for word: it can be about something else, or another agent's. Better asked twice than lost.
          const asking = new Set(decisions.asking(lead.id).map((c) => c.id));
          const read = new Set([...this.telling].flatMap((t) => (t.read ? [t.newsId] : [])));
          for (const { id, asks } of this.deps.repos.leadNews.list())
            if (asks && read.has(id) && ids.includes(asks.id) && !asking.has(asks.id))
              this.deps.repos.leadNews.settled(id);
          for (const m of new Set(found.map((f) => f.m))) this.deps.linked?.(m.agentId, m.id);
          // Their message was about each decision's issue (one answered from Needs-you, or to an agent on it, counted already).
          const about = new Map<ChatMessage, IssueRef[]>();
          for (const { d, m } of found)
            if (d.issue && !answers(m) && m.agentId === lead.id)
              about.set(m, [...(about.get(m) ?? []), d.issue]);
          for (const [m, issues] of about) this.deps.time?.decided(m, issues);
          const ok = approves.length
            ? ` The person approved ${approves.join(' and ')} for ${[...new Set(ds.map((d) => (d.issue as IssueRef).id))].join(', ')}: go ahead with ${approves.length === 1 ? 'it' : 'them'} when the time comes, without asking again.`
            : '';
          return `Closed: ${[...ds, ...early].map((d) => `"${clip(d.question, 120)}"`).join(', ')}.${ok}`;
        },
      },
    ];
  }

  /**
   * Whether the person could be replying to the decision as last asked: they
   * wrote it since, or it's their answer from its card that waited while it was
   * asked again, or their reply to the agent whose question it is, from before
   * the majordomo asked it. Those are to this decision whatever the words of the
   * question were, and it shows as answered (MessageLinkRepo.answeredAt).
   */
  private sinceAsked(m: ChatMessage, d: { id: string; createdAt: number }): boolean {
    return writtenAt(m) >= this.askedAt(d) || this.answersAsLastAsked(m, d.id);
  }

  /** Whether the message is the answer from the decision's card, or one to the agent on it, linked after it was last asked. */
  private answersAsLastAsked(m: ChatMessage, decisionId: string): boolean {
    const { links } = this.deps.repos;
    const asked = links.asked(decisionId);
    const toAgent = m.agentId !== this.deps.agents.lead()?.id;
    return (
      !!asked &&
      links
        .of(m.id)
        .some(
          (l) =>
            (l.role === 'answers' || (toAgent && l.role === 'about')) &&
            l.decisionId === decisionId &&
            l.seq > asked.seq,
        )
    );
  }

  /** When the decision was last asked: what the person wrote before isn't about it. */
  private askedAt(d: { id: string; createdAt: number }): number {
    return this.deps.repos.links.asked(d.id)?.at ?? d.createdAt;
  }

  /** What a decision is about, as inFlightKey, if an issue or a plan with none yet. */
  private keyOf(d: Pick<Decision, 'issue' | 'handOut'>): string | undefined {
    if (d.issue) return d.issue.id;
    const f = d.handOut ? this.deps.repos.delegations.get(d.handOut) : undefined;
    return f && (f.issue || f.draft) ? inFlightKey(f) : undefined;
  }

  /**
   * The decision a tell_papa call asks. A new one is refused while one open in
   * its room may be the same question (see sameQuestionOpen), unless the
   * majordomo says which: asked again (updates), or another question
   * (separate). A second question mustn't take the first one's place
   * unanswered, nor sit on a second card beside it.
   */
  private decisionToAsk(leadId: string, asked: AskedInChat, room: Room | undefined): Decision {
    const { decisions, repos } = this.deps;
    if (asked.updates && asked.separate)
      throw new Error(
        `Give updates (this asks decision ${asked.updates} again, on its card) or separate: true (another question, on a card of its own), not both. Nothing was shown.`,
      );
    const asking = decisions?.asking(leadId) ?? [];
    const waiting = [
      ...asking,
      ...(decisions?.open() ?? []).filter((i) => !asking.some((c) => c.id === i.id)),
    ];
    const updated = asked.updates ? waiting.find((d) => d.id === asked.updates) : undefined;
    if (asked.updates && !updated)
      throw new Error(
        `Decision ${asked.updates} isn't open: list_decisions shows the open ones. To ask a new one, leave updates out.`,
      );
    if (asked.queuedId) {
      const q = room && repos.workQueue.list(room.id).find((x) => x.id === asked.queuedId);
      if (!updated || !q || q.args.issue?.id !== updated.issue?.id)
        throw new Error(
          `queuedId is for asking one of your own open decisions again (updates) to start the work queued on its issue in that room. Otherwise the app has marked the decision: give none. Nothing was shown.`,
        );
    }
    if (updated && updated.room?.id !== room?.id)
      throw new Error(
        `"${clip(updated.question, 120)}" is about ${updated.room ? updated.room.name : 'no room'}: ask it again there.`,
      );
    let about: Pick<Decision, 'issue' | 'handOut'> = {};
    const issueId = asked.issueId?.trim();
    if (asked.issueId !== undefined && !issueId)
      throw new Error('issueId is blank: give the issue, or leave issueId out. Nothing was shown.');
    if (issueId) {
      if (!room) throw new Error('An issue is in flight in a room: give the room too.');
      // As Linear writes it, whatever case the majordomo typed: the checks below compare that.
      const named = (ref: IssueRef | null | undefined) => ref?.id.toUpperCase() === issueId.toUpperCase();
      const f = repos.delegations.issuesInFlight(room.id).find((x) => named(x.issue));
      const queued = repos.workQueue.list(room.id).find((q) => named(q.args.issue));
      if (f?.issue) about = { issue: f.issue, handOut: f.delegationId };
      else if (queued) about = { issue: queued.args.issue };
      else throw new Error(`${issueId} isn't in flight or queued in ${room.name}: leave issueId out.`);
    }
    if (updated) {
      const { room: where, issue, handOut, plan } = updated;
      const queuedId = asked.queuedId ?? updated.queuedId;
      return {
        room: where,
        question: asked.question,
        ...(issue ? { issue } : {}),
        ...(handOut ? { handOut } : {}),
        ...(queuedId ? { queuedId } : {}),
        ...(plan ? { plan } : {}),
        ...about,
      };
    }
    const key = about.issue?.id;
    const same = waiting.filter((d) => this.sameQuestionOpen(d, room, key));
    if (same.length && !asked.separate) {
      // Each open one with its own issue: one on none may be what's refused, whatever this one names.
      const where = room ? `in ${room.name}` : 'about no room';
      const those = same.length > 1 ? 'one of those' : 'that';
      throw new Error(
        `Already waiting on the person ${where}: ${same.map((d) => `decision ${d.id} (${d.issue ? d.issue.id : 'on no issue'}, "${clip(d.question, 120)}")`).join(', ')}. If this asks ${those} again or adds to it (another choice on it, a follow-up, its links), give its id as updates, with the question as it now stands (or no decision, if nothing about it changed). Only if the person could answer this fully without ${those}, and it repeats no part of ${those}, give separate: true. Nothing was shown.`,
      );
    }
    return { room: room ? tagOf(room) : null, question: asked.question, ...about };
  }

  /**
   * Whether an open decision may ask what a new one in `room` about issue `key`
   * would: one in the same room (or both in none) on the same issue, or where
   * either is on none, as a question about the room may be about any of its work.
   */
  private sameQuestionOpen(d: Decision, room: Room | undefined, key: string | undefined): boolean {
    if ((d.room?.id ?? null) !== (room?.id ?? null)) return false;
    const theirs = this.keyOf(d);
    return theirs === undefined || key === undefined || theirs === key;
  }

  /** A message of the person's by id (or the one an ask_papa question's card stands for), else their latest. */
  private personsMessage(id?: string): ChatMessage | undefined {
    const lead = this.deps.agents.lead();
    if (!lead) return undefined;
    const { messages, needsYou } = this.deps.repos;
    if (!id) return messages.latest(lead.id, 'fromPerson');
    const asked = needsYou.answered(lead.id).find((q) => q.messageId === id);
    return this.theirMessages(lead.id).find((m) => m.id === (asked?.id ?? id));
  }

  /** The open decisions the message may be matched to, throwing for any it can't be a reply to. */
  private repliedTo(m: ChatMessage | undefined, ids: string[]): Array<NeedsYouItem & { kind: 'decision' }> {
    if (!ids.length) return [];
    if (!m) throw new Error('There is no message of the person’s to match to a decision.');
    const answering = this.deps.repos.links.answering(m.id);
    return ids.map((id) => {
      const d = this.deps.decisions?.open().find((i) => i.id === id);
      if (!d)
        throw new Error(`Decision ${id} isn't open: list_decisions shows the open ones. Nothing was noted.`);
      if (answering && answering !== id)
        throw new Error(
          `The person's message is their answer from Needs-you to "${clip(answeredQuestion(this.deps.repos, m.id) ?? 'another decision', 120)}": it's about that decision only, not "${clip(d.question, 120)}". Nothing was noted.`,
        );
      if (!this.sinceAsked(m, d))
        throw new Error(
          `The person wrote that before you asked "${clip(d.question, 120)}", so it isn't about it. Nothing was noted.`,
        );
      return d;
    });
  }

  /**
   * Keeps what the person's message is about (about_issue): the decisions it
   * replies to, and the rooms given or where its issues are. With none of
   * these, about nothing in particular; but an issue in no room it knows of
   * leaves it unsaid, as does null (it isn't clear). Returns the decisions
   * still waiting on them on those issues that it wasn't matched to.
   */
  private linkAbout(
    m: ChatMessage,
    given: { issues: IssueRef[]; rooms: Room[]; decisions: Array<Decision & { id: string }> } | null,
  ): Array<NeedsYouItem & { kind: 'decision' }> {
    const { repos } = this.deps;
    const about = given ?? { issues: [], rooms: [], decisions: [] };
    const ids = new Set(about.issues.map((i) => i.id));
    // An answer from a Needs-you card counts for that card only.
    const answering = repos.links.answering(m.id);
    if (!answering) {
      const rooms = new Set([
        ...about.rooms.map((r) => r.id),
        ...repos.delegations
          .issuesInFlight()
          .flatMap((f) => (f.issue && ids.has(f.issue.id) ? [f.roomId] : [])),
        ...repos.workQueue
          .list()
          .flatMap((q) => (q.args.issue && ids.has(q.args.issue.id) ? [q.roomId] : [])),
      ]);
      const to: LinkTarget[] = [
        ...about.decisions.map((d) => ({ decisionId: d.id })),
        ...[...rooms].map((roomId) => ({ roomId })),
      ];
      repos.links.setAbout(m.id, to.length || ids.size || !given ? to : [{}]);
      this.deps.linked?.(m.agentId, m.id);
      const keys = new Set([...ids, ...about.decisions.flatMap((d) => this.keyOf(d) ?? [])]);
      const latest = repos.messages.latest(m.agentId, 'fromPerson');
      // Said again: it replaces what was said. An older message is in no agent's instructions now.
      if (m.id === latest?.id) this.said.message = keys;
      else if (!latest || m.createdAt > latest.createdAt) for (const k of keys) this.said.also.add(k);
    }
    const replied = repos.links.answeredAt();
    return (this.deps.decisions?.open() ?? []).filter(
      (d) => !answering && d.issue && ids.has(d.issue.id) && !replied.has(d.id),
    );
  }

  /** These words of the person's closed these decisions. */
  private heard(decisions: Decision[], quote: string): void {
    const about = new Set(decisions.flatMap((d) => this.keyOf(d) ?? []));
    for (const key of about) this.said.also.add(key);
    this.said.quotes.push({ words: wordsOf(quote), about });
  }

  /**
   * Before the majordomo instructs an agent on an issue (or a plan with none
   * yet), answering the person: one they still have a decision to make on gets
   * nothing from a message that isn't about it, and none gets their words about
   * another's decision. A task on neither (a question, a small command) may
   * go to an agent that waits on a decision, or be the person's own question to
   * it, so only their words are checked, against what the agent has in flight,
   * if anything. Not in a turn a report or the app started.
   */
  private checkInstructs(
    task: Pick<Delegation, 'issue' | 'draft'>,
    workerId: string | undefined,
    text: string,
  ): void {
    const { agents, repos, decisions } = this.deps;
    const lead = agents.lead();
    if (!lead || !decisions) return;
    const m = agents.messages(lead.id).findLast((x) => x.body.type === 'user');
    if (m?.body.type !== 'user' || m.body.from) return;
    const names = Boolean(task.issue || task.draft);
    const on = names ? task : workerId ? this.latestInFlight(workerId) : undefined;
    const key = on && inFlightKey(on);
    if (!on || !key) return;
    const name = on.issue?.id ?? 'that plan';
    const about = new Set([...this.said.message, ...this.said.also]);
    for (const l of repos.links.of(m.id)) {
      const d = l.decisionId ? repos.needsYou.get(l.decisionId) : undefined;
      const k = d?.kind === 'decision' ? this.keyOf(d) : undefined;
      if (k) about.add(k);
    }
    const waiting = decisions.open().find((d) => this.keyOf(d) === key);
    const open = names ? waiting : undefined;
    if (open && !about.has(key)) {
      const waits = `"${clip(open.question, 120)}" (decision ${open.id}) still waits on the person, and`;
      const other = answeredQuestion(repos, m.id);
      throw new Error(
        other
          ? `${waits} their message is their answer from Needs-you to "${clip(other, 120)}", about that only: send nothing on ${name} from it. Nothing was sent.`
          : `${waits} you haven't said their message is about ${name}. If it is, say so first with about_issue (with that decision in decisions, if it replies to it). If it isn't, send nothing on ${name} from it. Nothing was sent.`,
      );
    }
    const words = wordsOf(text);
    const whole = wordsOf(m.body.text);
    const { quotes } = this.said;
    // The same words may have closed this one's decision too, in a call of their own.
    const its = (q: string) => quotes.some((x) => x.words === q && x.about.has(key));
    const others =
      quotes.some((q) => q.about.size > 0 && !its(q.words) && distinct(q.words) && words.includes(q.words)) ||
      // The whole message, when it's about something else too.
      ((names || !!waiting) &&
        [...about].some((k) => k !== key) &&
        !its(whole) &&
        distinct(whole) &&
        words.includes(whole));
    if (others)
      throw new Error(
        `That has the person's words about something else than ${name}: give this agent only the part about its own issue, in your own words if one part is about several. Nothing was sent.`,
      );
  }

  /** What the agent last planned or worked on that's still in flight in its room, if anything. */
  private latestInFlight(workerId: string): Delegation | undefined {
    const roomId = this.deps.agents.get(workerId)?.roomId;
    const inFlight = roomId ? this.inFlightIn(roomId) : undefined;
    return this.deps.repos.delegations
      .list({ workerAgentId: workerId })
      .find((d) => (d.issue || d.draft) && inFlight?.has(inFlightKey(d)));
  }

  /**
   * A decision that no longer waits on the person (Needs-you closes it),
   * worked out from things as they stand, so it holds across a restart. Its
   * room was removed; the queued work it asks to start left the queue (started
   * or dropped) or the room is full; or what it's about was done or released,
   * or is neither in flight nor queued there any more. Handing out more work
   * on it doesn't settle it, as that isn't the person's answer, except that
   * once they've replied to a plan's decision, handing out the work does.
   * Without `id`, it's still being asked.
   */
  decisionSettled(d: Decision & { id?: string }): boolean {
    const { id } = d;
    return this.settledBy(d, id === undefined ? undefined : () => this.deps.repos.links.answeredAt().has(id));
  }

  /**
   * decisionSettled's rules, for a decision or an ask's AskSettle. `replied`:
   * whether the person has answered it; undefined while it's still being asked.
   */
  private settledBy(
    d: Pick<Decision, 'issue' | 'handOut' | 'queuedId' | 'plan'> & { room: RoomTag | null },
    replied: (() => boolean) | undefined,
  ): boolean {
    if (!d.room) return false;
    const room = this.deps.rooms.get(d.room.id);
    if (!room) return true;
    const { delegations, workQueue } = this.deps.repos;
    if (d.queuedId) return this.full(room) || !workQueue.get(d.queuedId);
    const inFlight = delegations.issuesInFlight(room.id);
    if (!d.handOut) {
      if (!d.issue) return false;
      const { id } = d.issue;
      return (
        !inFlight.some((f) => f.issue?.id === id) &&
        !workQueue.list(room.id).some((q) => q.args.issue?.id === id)
      );
    }
    const asked = delegations.get(d.handOut);
    const key = this.keyOf(d);
    const f = inFlight.find((x) => inFlightKey(x) === key);
    // Done or released since, whether or not it was handed out anew.
    if (!asked || !f || f.since > asked.createdAt) return true;
    if (!d.plan || f.delegationId === d.handOut) return false;
    // The plans were asked again, or the work given, in the reply that was to ask.
    if (!replied) return true;
    const latest = delegations.get(f.delegationId);
    return latest?.phase === 'work' && replied();
  }

  /**
   * Whether work the person's answer to the decision is for is under way, as far
   * as they're concerned: a task on what it's about, in its room, that's running,
   * paused (it carries on by itself), still finishing in the background, or whose
   * end the majordomo hasn't dealt with yet. What isn't on an issue or plan (a
   * question to an agent, a small command) is for the decisions the message of
   * theirs it was handed out from replies to, or with none, for the issue its
   * agent is on. Their latest message isn't what it was handed out from when a
   * report came in since: then only that issue counts, as a card back too soon
   * is better than one hidden by work that isn't for it. A decision on no issue
   * or plan has only that message to go by, even for work that names an issue.
   */
  workingOn(d: Decision & { id: string }): boolean {
    const { agents, delegations, links, messages } = this.deps.repos;
    const held = [...this.holding.values()].flatMap((h) => (h.reported ? [h.delegationId] : []));
    const live = [
      ...delegations.list({ status: 'running' }),
      ...delegations.list({ status: 'paused' }),
      ...[...new Set([...held, ...[...this.telling].flatMap((t) => t.ids)])].flatMap(
        (id) => delegations.get(id) ?? [],
      ),
    ];
    if (!live.length) return false;
    const key = this.keyOf(d);
    return live.some((t) => {
      if (d.room && agents.get(t.workerAgentId)?.roomId !== d.room.id) return false;
      if (key && (t.issue || t.draft)) return inFlightKey(t) === key;
      const repliedTo = links.repliesTo(t.goalId);
      if (repliedTo.length && messages.lastSentBy(t.goalId, t.createdAt)) return repliedTo.includes(d.id);
      const on = key && this.latestInFlight(t.workerAgentId);
      return !!on && inFlightKey(on) === key;
    });
  }

  /** The majordomo's open decisions on the issue or plan an agent is on: what the person writes to it is about those. */
  decisionsOn(agentId: string): string[] {
    const on = this.latestInFlight(agentId);
    const key = on && inFlightKey(on);
    if (!key) return [];
    const roomId = this.deps.agents.get(agentId)?.roomId;
    return this.deps.repos.needsYou
      .open()
      .flatMap((i) =>
        i.kind === 'decision' && i.room?.id === roomId && this.keyOf(i) === key ? [i.id] : [],
      );
  }

  /** The threads service, once there is one. */
  private get threads(): IThreadService | undefined {
    return this.deps.threads?.();
  }

  /** The issue as handed out or queued, for its thread's title and room. */
  private knownIssue(issueId: string): IssueRef | undefined {
    const { delegations, workQueue } = this.deps.repos;
    const id = issueId.toUpperCase();
    return (
      delegations.list().find((d) => d.issue?.id.toUpperCase() === id)?.issue ??
      workQueue.list().find((q) => q.args.issue?.id.toUpperCase() === id)?.args.issue ??
      undefined
    );
  }

  /** The thread a task is in: its issue's, else the one it was handed out in (a plan with no issue yet, a question). */
  private threadOfTask(d: Pick<Delegation, 'issue'> & { threadId?: string | null }): Thread | undefined {
    const threads = this.threads;
    if (!threads) return undefined;
    if (d.issue) return threads.resolve({ issueId: d.issue.id });
    return d.threadId ? threads.get(d.threadId) : undefined;
  }

  /**
   * The thread an agent's question goes in: that of the task it's on, or of
   * what it last planned or worked on that's still in flight; with neither, a
   * new one titled with the question, in its room.
   */
  private agentThread(worker: Pick<Agent, 'id' | 'name' | 'roomId'>, question: string): Thread {
    const threads = this.threads;
    if (!threads) throw new Error('There are no threads.');
    const task = this.runningDelegation(worker.id) ?? this.latestInFlight(worker.id);
    const on = task && this.threadOfTask(task);
    return (
      on ??
      threads.resolve({
        new: `${worker.name}: ${clip(question.replace(/\s+/g, ' ').trim(), 80)}`,
        ...(worker.roomId ? { room: worker.roomId } : {}),
      })
    );
  }

  /** An agent's open prompt, as an ask: who alone may answer it is kept with it, so it holds once the prompt is late. */
  private promptAsk(p: OpenPermission) {
    const personOnly = p.questions ? this.deps.agents.onlyThePerson(p) : this.notYours(p);
    return {
      kind: 'permission' as const,
      requestId: p.requestId,
      tool: p.tool,
      input: p.input,
      ...(p.title ? { title: p.title } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      ...(p.plan ? { plan: p.plan } : {}),
      ...(p.questions ? { questions: p.questions } : {}),
      ...(personOnly ? { personOnly } : {}),
    };
  }

  /**
   * What the threads service needs from the agents and this service. Kept
   * across restarts: the error the person dismissed (a setting).
   */
  threadPeers(): ThreadPeers {
    const { agents, repos, rooms } = this.deps;
    const live = (ask: AskRow) =>
      ask.kind === 'permission'
        ? agents.openPermissions(ask.agentId).find((p) => p.requestId === ask.requestId)
        : undefined;
    return {
      leadId: () => agents.lead()?.id ?? null,
      issue: (issueId) => this.knownIssue(issueId),
      roomName: (roomId) => rooms.get(roomId)?.name,
      roomOfIssue: (issueId) => {
        const id = issueId.toUpperCase();
        return (
          repos.delegations.issuesInFlight().find((f) => f.issue?.id.toUpperCase() === id)?.roomId ??
          repos.workQueue.list().find((q) => q.args.issue?.id.toUpperCase() === id)?.roomId ??
          null
        );
      },
      isLive: (ask) => !!live(ask),
      onlyThePerson: (ask) => ask.kind === 'permission' && (!!ask.plan || !!ask.personOnly),
      settled: (ask) => this.askSettled(ask),
      toAgent: async (ask, answer) => {
        const answers = Array.isArray(answer) ? answer : [answer];
        const p = live(ask);
        if (p?.questions) {
          agents.answerQuestion(p.requestId, answers);
          return;
        }
        if (p) throw new Error(`That's ${p.agentName}'s ${p.tool} prompt: answer it there, allowing or denying it.`);
        const asked =
          ask.kind === 'question'
            ? `"${ask.question}"`
            : ask.kind === 'permission' && ask.questions
              ? ask.questions.map((q) => `"${q.question}"`).join(', ')
              : 'your question';
        // The person's words, as theirs; which question they answer is for the agent only.
        await agents.send(ask.agentId, answers.join('\n'), {
          preface: `The person's answer to what you asked, ${asked}:`,
        });
      },
      toMajordomo: (text, to) => {
        const lead = agents.lead();
        if (!lead) return Promise.reject(new Error('There is no majordomo.'));
        const ask = to.answering ? this.threads?.history(to.threadId).asks.find((a) => a.id === to.answering) : undefined;
        const asked = ask?.kind === 'question' ? ask.question : undefined;
        const title = this.threads?.get(to.threadId)?.title;
        return new Promise<ChatMessage>((resolve, reject) => {
          agents
            .send(lead.id, text, {
              preface: asked
                ? `The person's answer to "${asked}"${title ? ` (thread "${title}", ${to.threadId})` : ''}:`
                : `The person, in thread "${title ?? to.threadId}" (${to.threadId}):`,
              onDeliver: resolve,
            })
            .catch(reject);
        });
      },
      unsent: () => undefined,
      lastError: () => {
        const lead = agents.lead();
        if (!lead) return null;
        const m = agents
          .messages(lead.id)
          .findLast((x) => x.body.type === 'error' || (x.body.type === 'assistant' && x.role === 'assistant'));
        if (m?.body.type !== 'error' || repos.settings.get(DISMISSED_ERROR) === m.id) return null;
        return { messageId: m.id, message: m.body.message, at: m.createdAt };
      },
      dismissError: (messageId) => repos.settings.set(DISMISSED_ERROR, messageId),
    };
  }

  /**
   * An ask that settled by itself (ThreadPeers.settled): an agent's once the
   * agent is gone, as nobody can answer it then; a question the app or the
   * majordomo asked by the rules of its AskSettle (decisionSettled), where
   * the person's reply is anything they wrote in its thread since it was asked.
   */
  private askSettled(ask: AskRow): boolean {
    const { repos } = this.deps;
    const lead = this.deps.agents.lead();
    if (ask.agentId !== APP_SENDER && ask.agentId !== lead?.id) {
      const agent = repos.agents.get(ask.agentId);
      if (!agent || agent.archivedAt !== null) return true;
    }
    if (ask.kind !== 'question' || !ask.settle) return false;
    return this.settledBy(ask.settle, () => {
      const history = this.threads?.history(ask.threadId);
      return !!history?.entries.some(
        (e) =>
          e.message.body.type === 'user' &&
          !e.message.body.from &&
          writtenAt(e.message) >= ask.createdAt,
      );
    });
  }

  /** For list_threads: the asks open there, each as the majordomo sees it. */
  private shownAsk(a: ReturnType<IThreadService['openAsks']>[number]) {
    const from =
      a.agentId === APP_SENDER
        ? 'the app'
        : a.agentId === this.deps.agents.lead()?.id
          ? 'you'
          : (this.deps.repos.agents.get(a.agentId)?.name ?? 'an archived agent');
    const what =
      a.kind === 'question'
        ? { question: a.question, ...(a.options ? { options: a.options } : {}) }
        : a.kind === 'crew'
          ? { crew: a.agentIds.map((id) => this.deps.repos.agents.get(id)?.name ?? id) }
          : {
              tool: a.tool,
              ...(a.questions ? { questions: a.questions } : { input: clip(JSON.stringify(a.input) ?? '', 600) }),
              ...(a.personOnly ? { onlyThePerson: a.personOnly } : {}),
              ...(a.plan ? { onlyThePerson: 'a plan to approve' } : {}),
            };
    return {
      askId: a.id,
      from,
      waitsOn: a.waitsOn === 'papa' ? 'the person' : 'you',
      ...what,
      ...(a.late ? { late: true } : {}),
      askedAt: iso(a.createdAt),
    };
  }

  /** For the majordomo: agents' processes, each in its agent's worktree; the dev script on its room's port. */
  private devServerTools(): AppTool[] {
    const dev = this.deps.devServers;
    if (!dev) return [];
    return [
      {
        name: 'list_dev_servers',
        description:
          'Lists the processes the app runs for agents (dev servers, watchers, listeners): whose, its name ("dev" is the room\'s dev script), which room and folder, its URL and port if it has one, the names of the env variables it was given (never their values), and whether it\'s starting, running or crashed (with why).',
        input: {},
        run: async () => json(dev.list()),
      },
      {
        name: 'start_dev_server',
        description:
          "Starts an agent's dev server (its worktree, so its branch) on its room's port, replacing the server that had that port, so the person sees that agent's work there. Waits until it answers and gives its URL. Use when the person asks to see an agent's work running.",
        input: { agent: z.string().max(200).describe('Agent id or name.') },
        run: async (a, call) => {
          const worker = this.findWorker(String(a.agent));
          call.about({ agentIds: [worker.id] });
          const s = await dev.start(worker.id, 'switch');
          // An Electron dev build has no URL: it opens its own window.
          return s.url
            ? `${s.agentName}'s dev server answers at ${s.url}.`
            : `${s.agentName}'s dev server is running.`;
        },
      },
      {
        name: 'stop_dev_server',
        description:
          "Stops an agent's processes (one by name, or all of them), or every one in a room. Give agent or room.",
        input: {
          agent: z.string().max(200).optional().describe('Agent id or name.'),
          name: z
            .string()
            .max(40)
            .optional()
            .describe("One of the agent's processes, as list_dev_servers names it."),
          room: z.string().max(200).optional().describe('Room id or name.'),
        },
        run: async (a, call) => {
          if (a.agent) {
            const worker = this.findWorker(String(a.agent));
            call.about({ agentIds: [worker.id] });
            const name = a.name === undefined ? undefined : String(a.name);
            if (name === undefined ? !dev.ofAgent(worker.id).length : !dev.get(worker.id, name))
              return `${worker.name} has ${name === undefined ? 'nothing' : `no "${name}"`} running.`;
            await dev.stop(worker.id, name);
            return `Stopped ${worker.name}'s ${name === undefined ? 'processes' : `"${name}"`}.`;
          }
          if (!a.room) throw new Error('Give agent or room.');
          const room = this.findRoom(String(a.room));
          call.about({ roomIds: [room.id] });
          await dev.stopRoom(room.id);
          return `Stopped the processes in ${room.name}.`;
        },
      },
    ];
  }

  /** Notes the agent a call acts on: a worker (the majordomo's own prompts are in no room). */
  private aboutAgent(call: ToolCall, agentId: string): void {
    if (agentId !== this.deps.agents.lead()?.id) call.about({ agentIds: [agentId] });
  }

  /** Notes the agent a call about a delegation acts on. */
  private aboutDelegation(call: ToolCall, id: string): void {
    const d = this.deps.repos.delegations.get(id);
    if (d) call.about({ agentIds: [d.workerAgentId] });
  }

  /** Notes the room queued work waits in, and the agent it's for. */
  private aboutQueued(call: ToolCall | undefined, q: QueuedWork): void {
    const agent = agentOf(q);
    call?.about({ roomIds: [q.roomId], ...(agent ? { agentIds: [agent] } : {}) });
  }

  /** The delegation a tool acts on: its delegationId, or the agent's task that `ofAgent` picks. */
  private delegationArg(
    a: Record<string, unknown>,
    call: ToolCall,
    ofAgent: (worker: Agent) => Delegation,
  ): string {
    if (a.delegationId) {
      this.aboutDelegation(call, String(a.delegationId));
      return String(a.delegationId);
    }
    if (!a.agent) throw new Error('Give delegationId, or agent.');
    const worker = this.findWorker(String(a.agent));
    call.about({ agentIds: [worker.id] });
    return ofAgent(worker).id;
  }

  /** The agent's task under way, for cancelling it by the agent's name. */
  private runningTaskOf(worker: Agent): Delegation {
    const d = this.deps.repos.delegations.list({ workerAgentId: worker.id, status: 'running' })[0];
    if (!d) {
      throw new Error(
        `${worker.name} has no task running.${this.deps.agents.backgroundTasks(worker.id).length ? ' To stop its background work, use stop_background.' : ''}`,
      );
    }
    return d;
  }

  /** An agent's open permission prompts, for the majordomo to see or answer. */
  private openPrompts(agentId: string) {
    return this.deps.agents.openPermissions(agentId).map((p) => ({
      requestId: p.requestId,
      tool: p.tool,
      ...(p.title ? { title: p.title } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      // Questions are answered with the person's words (pass_on_answer), never by the rules for tool prompts.
      ...(p.questions ? { questions: p.questions } : { input: clip(JSON.stringify(p.input) ?? '', 1500) }),
      ...((n) => (n ? { onlyThePerson: n } : {}))(p.questions ? undefined : this.notYours(p)),
    }));
  }

  /**
   * Why the majordomo may not answer this prompt, if so: the person's own
   * (AgentManager.onlyThePerson), a planner's (approving its tools could start
   * work before the person chose), one answering a question (it's only to read),
   * or not on work the majordomo handed out.
   */
  private notYours(p: OpenPermission): string | undefined {
    const only = this.deps.agents.onlyThePerson(p);
    if (only) return only;
    const reading = this.readOnly(p.agentId);
    if (reading === 'plan') {
      return `${p.agentName} is only planning, and the person hasn't chosen a plan yet, so only they answer its prompts`;
    }
    if (reading === 'ask') {
      return `${p.agentName} is only answering a question, which changes nothing, so only the person answers its prompts`;
    }
    const work = this.deps.repos.delegations
      .list({ workerAgentId: p.agentId, status: 'running' })
      .some((d) => d.phase === 'work');
    if (!work) return `${p.agentName} isn't on a task you handed out, so only the person answers its prompts`;
    return undefined;
  }

  listRooms() {
    const workers = this.workers();
    const load = this.roomLoad();
    return this.deps.rooms.list().map((r) => {
      const l = load.find((x) => x.roomId === r.id);
      const here = workers.filter((a) => a.roomId === r.id);
      const helpers = Object.fromEntries(here.flatMap((a) => (a.helperFor ? [[a.name, a.helperFor]] : [])));
      const approved = this.approvedIn(l?.inFlight ?? []);
      return {
        id: r.id,
        name: r.name,
        kind: r.kind,
        path: r.path,
        repos: r.repos,
        agents: here.map((a) => a.name),
        ...(Object.keys(helpers).length ? { helpers } : {}),
        inFlight: l?.inFlight.map((f) => this.flightName(f)) ?? [],
        ...(Object.keys(approved).length ? { approved } : {}),
        limit: l?.limit ?? null,
        queued: l?.queue.length ?? 0,
      };
    });
  }

  /** By issue in flight, the later steps the person approved ahead since it was first handed out (decided). */
  private approvedIn(inFlight: InFlightIssue[]): Record<string, ApprovalStep[]> {
    return Object.fromEntries(
      inFlight.flatMap((f) => {
        if (!f.issue) return [];
        const steps = [
          ...new Set(this.deps.repos.approvals.list(f.issue.id, f.roomId, f.since).map((x) => x.step)),
        ];
        return steps.length ? [[f.issue.id, steps]] : [];
      }),
    );
  }

  /** Each room's issues in flight against its limit, and its queue. */
  roomLoad(): RoomLoad[] {
    const inFlight = this.deps.repos.delegations.issuesInFlight();
    const queue = this.deps.repos.workQueue.list();
    const blocked = this.workers().filter((a) => this.blocked(a.id));
    const paused = this.deps.repos.delegations.paused();
    return this.deps.rooms.list().map((r) => {
      const here = inFlight.filter((f) => f.roomId === r.id);
      const full = this.full(r);
      return {
        roomId: r.id,
        limit: this.limitOf(r),
        full,
        inFlight: here,
        queue: queue.filter((q) => q.roomId === r.id),
        blocked: blocked.filter((a) => a.roomId === r.id).map((a) => a.id),
        paused: Object.fromEntries(
          paused.flatMap((d) =>
            d.resumeAt !== null && this.deps.repos.agents.get(d.workerAgentId)?.roomId === r.id
              ? [[d.workerAgentId, d.resumeAt]]
              : [],
          ),
        ),
      };
    });
  }

  /**
   * When a room's next queued work could start (all of delegate's checks pass,
   * so the room, its engine and its crew have space): starts it, if the
   * person's setting says so, and tells the majordomo; otherwise tells the
   * majordomo, to ask the person. Work that can't start (its agent archived or
   * busy, say) is passed over, and checks stop at the first that would. Once per
   * work becoming startable: not again for the same work until the room's
   * queue changes (work starts, is dropped or moved) or the room fills up and
   * frees. After a restart, again. Work started by itself sets off the check
   * again (changed), so the next in line follows while there's space.
   */
  /** Turned on, the setting starts what the majordomo was already told about, too. */
  autoStartChanged(): void {
    if (this.deps.autoStart?.()) this.announced.clear();
    this.changed();
  }

  announceFreeSlots(): void {
    const { agents, repos } = this.deps;
    for (const room of this.deps.rooms.list()) if (this.full(room)) this.announced.delete(room.id);
    const lead = agents.lead();
    // Not until it can take the message: its engine's sign-in is checked after startup (and re-checks then).
    if (!lead || !agents.engines().find((e) => e.id === lead.engine)?.ready) return;
    // Still waiting in its queue (it's mid-reply): not again.
    const held = agents.queued(lead.id).map((m) => m.text);
    for (const room of this.deps.rooms.list()) {
      if (this.full(room)) continue;
      const queue = repos.workQueue.list(room.id);
      const next = queue.find((q) => this.startable(q));
      const told = this.announced.get(room.id) ?? new Set<string>();
      if (!next || told.has(next.id)) continue;
      told.add(next.id);
      this.announced.set(room.id, told);
      if (this.deps.autoStart?.()) {
        // A failure is told as an ask: not tried again until the queue changes.
        this.startQueued(next.id, { by: 'app' }).catch((err: Error) =>
          this.askToStart(room, next, queue.length - 1, `It couldn't start by itself: ${err.message}`),
        );
        continue;
      }
      if (held.some((t) => t.includes(`(queued id ${next.id})`))) continue;
      this.askToStart(room, next, queue.length - 1);
    }
  }

  /** Tells the majordomo queued work could start, for it to ask the person. */
  private askToStart(room: Room, next: QueuedWork, more: number, why = ''): void {
    const { agents } = this.deps;
    const lead = agents.lead();
    if (!lead) return;
    // The majordomo's own questions on that issue: only it can tell whether one asks this.
    const { decisions } = this.deps;
    const own = [...(decisions?.open() ?? []), ...(decisions?.asking(lead.id) ?? [])].filter(
      (d, i, all) =>
        !d.queuedId &&
        !!d.issue &&
        d.issue.id === next.args.issue?.id &&
        d.room?.id === room.id &&
        all.findIndex((x) => x.id === d.id) === i,
    );
    const text = [
      `A slot is free in ${room.name}: ${this.queuedName(next, true)} is next in its queue${next.position > 1 ? ' that can start' : ''} (queued id ${next.id})`,
      more ? `, and ${more} more ${more === 1 ? 'is' : 'are'} queued` : '',
      why ? `. ${why.replace(/\.$/, '')}` : '',
      `. Ask the person whether to start it, with tell_papa for ${room.name} (the app has marked the decision already: give it none), and call start_queued only if they say yes.`,
      own.length
        ? ` You already ask them about it: ${own.map((d) => `decision ${d.id} ("${clip(d.question, 120)}")`).join(', ')}. If that's whether to start it, ask that one again instead (its id as the decision's updates, and this queued id as its queuedId), so it stays one card.`
        : '',
    ].join('');
    const ask: Decision = {
      room: tagOf(room),
      question: `Start ${this.queuedName(next, true)} in ${room.name}?`,
      ...(next.args.issue ? { issue: next.args.issue } : {}),
      queuedId: next.id,
    };
    agents
      .send(lead.id, text, {
        from: APP_SENDER,
        fromRoomIds: [room.id],
        // Its reply asks the person.
        onDeliver: (m) => this.deps.decisions?.coming(lead.id, ask, { raisedBy: m.id }),
      })
      .catch(() => {
        // Not delivered (the app is closing, say): tell it on the next re-check.
        this.announced.get(room.id)?.delete(next.id);
      });
  }

  /** For list_queue: rooms with anything queued. */
  private listQueue() {
    // Only here, not in roomLoad (published on every change): it runs every check per item.
    const rooms = this.roomLoad().filter((l) => l.queue.length);
    if (!rooms.length) return 'Nothing is queued.';
    return rooms.map((l) => ({
      room: this.deps.rooms.get(l.roomId)?.name ?? l.roomId,
      limit: l.limit,
      inFlight: l.inFlight.map((f) => this.flightName(f)),
      queue: l.queue.map((q) => ({
        queuedId: q.id,
        position: q.position,
        kind: q.args.tool === 'plan' ? 'plan (two planners)' : (q.args.phase ?? 'work'),
        issue: q.args.issue?.id ?? null,
        title: q.args.issue?.title ?? null,
        agent:
          q.args.tool === 'plan'
            ? "(the room's crew)"
            : q.args.agent
              ? (this.deps.agents.get(q.args.agent)?.name ?? '(archived)')
              : q.args.name
                ? `(a new agent, ${q.args.name})`
                : '(a crew agent)',
        task: gist(q.args.task),
        queuedAt: new Date(q.queuedAt).toISOString(),
        // Why it wouldn't start now besides a full room (start_queued says the same), if anything.
        ...((b) => (b ? { blocked: b } : {}))(this.blockedBy(q, { anyway: true })),
      })),
    }));
  }

  /**
   * Starts queued work now, re-checking everything as delegate does. The
   * person's `anyway` goes over the room's limit (never an engine's cap).
   * Started by the person or the app (announceFreeSlots), the majordomo is
   * told which delegation it became.
   */
  async startQueued(
    id: string,
    opts: { by: 'person' | 'majordomo' | 'app'; anyway?: boolean; call?: ToolCall },
  ): Promise<string> {
    const { agents, repos } = this.deps;
    const q = repos.workQueue.get(id);
    if (!q) throw new Error('That queued work is gone: it was started or dropped.');
    this.aboutQueued(opts.call, q);
    if (this.starting.has(id)) throw new Error('That queued work is already starting.');
    const room = this.deps.rooms.get(q.roomId);
    if (!room) throw new Error('Its room no longer exists.');
    this.starting.add(id);
    let out: string;
    try {
      const how = { goalId: q.args.goalId, queued: q, anyway: opts.anyway, call: opts.call };
      out =
        q.args.tool === 'plan'
          ? await this.plan({ task: q.args.task, room: q.roomId, issue: q.args.issue }, how)
          : await this.dispatch(this.argsOf(q.roomId, q.args), how);
      // Its queue changed: the majordomo hears about what's next now, even if it heard of it before.
      this.announced.delete(q.roomId);
    } finally {
      this.starting.delete(id);
      this.changed();
    }
    const lead = agents.lead();
    if (opts.by !== 'majordomo' && lead) {
      const what = this.queuedName(q, false, 'queued work on ');
      const text =
        opts.by === 'person'
          ? `The person started ${what} in ${room.name}.\n\n${out}`
          : `A slot was free in ${room.name}, so the app started ${what} by itself, as the person's setting says. Tell the person it started.\n\n${out}`;
      // Not awaited: it waits while the majordomo is mid-reply, and the start (from the app) shouldn't.
      agents.send(lead.id, text, { from: APP_SENDER, fromRoomIds: [room.id] }).catch(() => undefined);
    }
    return out;
  }

  dropQueued(id: string, by: 'person' | 'majordomo', call?: ToolCall): string {
    const q = this.deps.repos.workQueue.get(id);
    if (!q || this.starting.has(id)) throw new Error('That queued work is gone: it was started or dropped.');
    this.aboutQueued(call, q);
    this.deps.repos.workQueue.remove(id);
    this.announced.delete(q.roomId);
    const room = this.deps.rooms.get(q.roomId)?.name ?? 'its room';
    const lead = this.deps.agents.lead();
    if (by === 'person' && lead) {
      this.deps.agents.note(
        lead.id,
        `The person dropped ${this.queuedName(q, false, 'the queued work on ')} in ${room}.`,
      );
    }
    this.changed();
    return `Dropped ${this.queuedName(q, false, 'the queued work on ')} in ${room}.`;
  }

  /** Moves queued work one place up (-1) or down (1); returns it, in its new place. */
  moveQueued(id: string, by: -1 | 1): QueuedWork {
    // Its place is kept to put it back if starting fails.
    if (this.starting.has(id)) throw new Error('That queued work is starting.');
    const was = this.deps.repos.workQueue.get(id)?.position;
    this.deps.repos.workQueue.move(id, by);
    const moved = this.deps.repos.workQueue.get(id) as QueuedWork;
    // Moved (not already at that end): its queue changed.
    if (moved.position !== was) this.announced.delete(moved.roomId);
    this.changed();
    return moved;
  }

  /**
   * "Stop counting": an abandoned issue leaves its room's count until it's
   * handed out again. A plan with no issue (named by any of its delegations)
   * leaves it for good.
   */
  release(
    ref: { issueId: string } | { delegationId: string },
    by: 'person' | 'majordomo',
    call?: ToolCall,
  ): string {
    const { repos } = this.deps;
    const inFlight = repos.delegations.issuesInFlight();
    let f: InFlightIssue | undefined;
    if ('issueId' in ref) {
      f = inFlight.find((x) => x.issue?.id === ref.issueId);
      if (!f) throw new Error(`${ref.issueId} isn't in flight.`);
    } else {
      const d = repos.delegations.get(ref.delegationId);
      if (!d) throw new Error(`No delegation ${ref.delegationId}.`);
      call?.about({ agentIds: [d.workerAgentId] });
      f = inFlight.find((x) =>
        d.issue ? x.issue?.id === d.issue.id : d.draft !== null && x.draft === d.draft,
      );
      if (!f) throw new Error(`Delegation ${ref.delegationId} isn't part of anything in flight.`);
    }
    call?.about({ roomIds: [f.roomId] });
    const what = this.flightName(f);
    if (f.issue) repos.issueTime.release(f.issue, Date.now());
    else repos.delegations.releaseDraft(f.draft as string);
    const lead = this.deps.agents.lead();
    const room = this.deps.rooms.get(f.roomId)?.name ?? 'its room';
    if (by === 'person' && lead) {
      this.deps.agents.note(lead.id, `The person stopped counting ${what} in ${room}.`);
    }
    this.changed();
    this.deps.released?.();
    const said = `${what.charAt(0).toUpperCase()}${what.slice(1)} no longer counts toward ${room}'s limit.`;
    return f.issue ? `${said} It counts again if it's handed out again.` : said;
  }

  /** Lets go of the agent's failed tasks, so they no longer keep it from new ones (blocked). */
  releaseTasks(agentId: string, by: 'person' | 'majordomo'): string {
    const worker = this.deps.agents.get(agentId);
    if (!worker || worker.role === 'lead') throw new Error('No such agent.');
    const n = this.deps.repos.delegations.releaseFailed(agentId, Date.now());
    const lead = this.deps.agents.lead();
    if (n && by === 'person' && lead) {
      this.deps.agents.note(
        lead.id,
        `The person let go of ${worker.name}'s failed tasks: it can take tasks again.`,
        worker.id,
      );
    }
    this.changed();
    return n
      ? `Let go of ${worker.name}'s ${n} failed task${n === 1 ? '' : 's'}: it can take tasks again.`
      : `${worker.name} has no failed tasks to let go of.`;
  }

  /** For the majordomo: an issue's id, or a plan with no issue by its latest delegation. */
  private flightName(f: InFlightIssue): string {
    return f.issue ? f.issue.id : `a plan with no issue (delegation ${f.delegationId})`;
  }

  /**
   * Queued work for the majordomo: `ME-2` (with its title if asked) for work, or
   * `a plan for ME-2`, or `a plan with no issue ("…")`. `work` goes before work's.
   */
  private queuedName(q: QueuedWork, title = false, work = ''): string {
    const { issue, task } = q.args;
    const named = issue && `${issue.id}${title ? ` "${clip(issue.title, 120)}"` : ''}`;
    const plan = q.args.tool === 'plan' || q.args.phase === 'plan';
    if (!plan) return `${work}${named}`;
    return named ? `a queued plan for ${named}` : `a queued plan with no issue ("${gist(task)}")`;
  }

  private changed(): void {
    this.deps.changed?.();
  }

  /** The room's limit on issues in flight; null for none. */
  private limitOf(room: Room): number | null {
    return issueLimitOf(room, this.deps.issueLimit?.() ?? DEFAULT_ROOM_LIMIT);
  }

  /** What's in flight in the room (inFlightKey), with what's being handed out there now. */
  private inFlightIn(roomId: string): Set<string> {
    return new Set([
      ...this.deps.repos.delegations.issuesInFlight(roomId).map(inFlightKey),
      ...(this.reserved.get(roomId) ?? []),
    ]);
  }

  private full(room: Room): boolean {
    const limit = this.limitOf(room);
    return limit !== null && this.inFlightIn(room.id).size >= limit;
  }

  private fullText(room: Room): string {
    const flying = this.deps.repos.delegations.issuesInFlight(room.id);
    const keys = new Set(flying.map(inFlightKey));
    const names = [
      ...flying.map((f) => this.flightName(f)),
      ...[...(this.reserved.get(room.id) ?? [])]
        .filter((k) => !keys.has(k))
        .map((k) => (k.startsWith('draft:') ? 'a plan with no issue being handed out' : k)),
    ];
    return `${room.name} is full: ${names.length} of ${this.limitOf(room)} issues are in flight there (${names.join(', ')})`;
  }

  /** Delegations running on an engine: the majordomo's tasks out on it. */
  private tasksOut(engine: EngineId): number {
    const { repos } = this.deps;
    return repos.delegations
      .list({ status: 'running' })
      .filter((d) => repos.agents.get(d.workerAgentId)?.engine === engine).length;
  }

  private engineName(id: EngineId): string {
    return this.deps.agents.engines().find((e) => e.id === id)?.name ?? id;
  }

  listAgents() {
    return this.workers().map((a) => {
      const last = this.deps.repos.delegations.list({ workerAgentId: a.id })[0];
      return {
        id: a.id,
        name: a.name,
        room: this.roomName(a),
        engine: a.engine,
        status: a.status,
        branch: a.branch,
        task: last ? gist(last.task) : null,
        runningDelegationId: last?.status === 'running' ? last.id : null,
        pausedDelegationId: last?.status === 'paused' ? last.id : null,
        resumesAt: last?.status === 'paused' ? iso(last.resumeAt) : null,
        blocked: this.blocked(a.id),
        background: this.deps.agents.backgroundTasks(a.id).map((t) => t.description),
        permissionPrompts: this.openPrompts(a.id),
        personWroteAt: iso(this.deps.agents.lastFromPerson(a.id)),
      };
    });
  }

  /**
   * What a fresh majordomo session starts with in place of the conversation:
   * the work under way, short, with where to read more.
   */
  briefing(): string {
    const { agents, repos } = this.deps;
    const name = (agentId: string) => agents.get(agentId)?.name ?? 'an archived agent';
    const issue = (i: IssueRef | null) => (i ? `${i.id} "${clip(i.title, 80)}"` : 'no issue');
    const lines: string[] = [];

    const rooms = this.roomLoad().map((l) => {
      const room = this.deps.rooms.get(l.roomId);
      const approved = this.approvedIn(l.inFlight);
      const flying = l.inFlight
        .map((f) => {
          const steps = f.issue && approved[f.issue.id];
          return `${this.flightName(f)}${steps ? ` [${steps.join(' and ')} approved ahead]` : ''}`;
        })
        .join(', ');
      return `${room?.name ?? '?'}: ${l.inFlight.length}${l.limit === null ? '' : `/${l.limit}`} in flight${flying ? ` (${flying})` : ''}${l.queue.length ? `, ${l.queue.length} queued` : ''}`;
    });
    if (rooms.length) lines.push(`Rooms: ${rooms.join('; ')}.`);

    const open = this.deps.time?.list() ?? [];
    if (open.length) {
      lines.push(
        'Open issues:',
        ...open.map((t) => {
          const plans = repos.delegations
            .list()
            .filter((d) => d.phase === 'plan' && d.status === 'done' && d.issue?.id === t.issue.id)
            // Newest first: the latest round, and any questions since.
            .slice(0, 4)
            .map((d) => `${name(d.workerAgentId)} (delegation ${d.id})`);
          const state = t.waiting
            ? 'waits on the person'
            : t.working
              ? 'an agent is on it'
              : t.growing
                ? 'the person is timing UAT on it'
                : 'idle';
          return `- ${issue(t.issue)}: ${state}${plans.length ? `; plans from ${plans.join(', ')}` : ''}`;
        }),
      );
    }

    const running = repos.delegations.list({ status: 'running' });
    if (running.length) {
      lines.push(
        'Tasks under way:',
        ...running.map((d) => {
          const waiting = this.holding.has(d.workerAgentId) ? ', waiting on its background work' : '';
          return `- delegation ${d.id}: ${name(d.workerAgentId)}, ${d.phase} on ${issue(d.issue)}${waiting}: ${gist(d.task)}`;
        }),
      );
    }

    const paused = repos.delegations.paused();
    if (paused.length) {
      lines.push(
        'Paused tasks (each carries on by itself when its usage limit resets):',
        ...paused.map(
          (d) =>
            `- delegation ${d.id}: ${name(d.workerAgentId)}, ${d.phase} on ${issue(d.issue)}, carries on at about ${d.resumeAt ? localTime(d.resumeAt) : '?'}: ${gist(d.task)}`,
        ),
      );
    }

    const queued = repos.workQueue.list();
    if (queued.length) {
      lines.push(
        'Queued work:',
        ...queued.map(
          (q) =>
            `- ${this.deps.rooms.get(q.roomId)?.name ?? '?'} #${q.position}: ${q.args.tool === 'plan' || q.args.phase === 'plan' ? (q.args.issue ? `a plan on ${issue(q.args.issue)}` : 'a plan with no issue') : issue(q.args.issue ?? null)}: ${gist(q.args.task)}`,
        ),
      );
    }

    // Only decided closes these when the person answers: a fresh session wouldn't know to.
    const decisions = this.deps.decisions?.open() ?? [];
    if (decisions.length) {
      lines.push(
        'Waiting on the person to decide (close each with decided once they have):',
        ...decisions.map(
          (d) => `- decision ${d.id}${d.room ? ` (${d.room.name})` : ''}: ${clip(d.question, 200)}`,
        ),
      );
    }

    const lead = agents.lead();
    const since = lead ? (agents.lastReplyMessage(lead.id)?.createdAt ?? null) : null;
    const wrote = this.workers().filter((a) => {
      const at = agents.lastFromPerson(a.id);
      return at !== null && (since === null || at > since);
    });
    if (wrote.length) {
      lines.push(
        `The person wrote directly to ${senders(wrote.map((a) => `${a.name} (${this.roomName(a)})`))} since your last reply: read_chat shows what was said.`,
      );
    }

    return [
      '\n\nThis is a fresh session. The person still sees the earlier chat, but you don\'t have it: if they refer to something in it you can\'t place, read it with read_chat (agent: "majordomo").',
      lines.length ? `What's under way now:\n${lines.join('\n')}` : 'Nothing is under way now.',
      'For more, use list_rooms, list_agents, list_queue, check, collect (with full: true for a plan or answer) and read_chat.',
    ].join('\n\n');
  }

  delegate(args: DelegateArgs, call?: ToolCall): Promise<string> {
    return this.dispatch(args, { call });
  }

  /**
   * `delegate`, and starting queued work: that keeps the goal it was handed out
   * under, isn't queued again, and with `anyway` goes over the room's limit.
   */
  private async dispatch(args: DelegateArgs, given: CheckOpts): Promise<string> {
    if (given.call) {
      const worker = args.agent ? this.findWorker(args.agent) : undefined;
      // A plan with no issue may be a follow-up on the agent's last one (countedAs).
      const last = worker && args.phase === 'plan' && !args.issue ? this.latestPlanOf(worker.id) : undefined;
      const draft = last && !last.issue ? last.draft : null;
      this.checkInstructs({ issue: args.issue ?? null, draft }, worker?.id, args.task);
    }
    const opts = { ...given, urgent: given.urgent ?? (await this.urgent(args.issue)) };
    // Checked and reserved with no await between: a second delegate can't slip in.
    const ok = this.vet(args, opts);
    const { counted } = ok;
    const name = args.name?.trim();
    if (ok.wait && counted) {
      // For no particular agent: whichever crew agent is free when it starts.
      return this.enqueue(
        {
          task: args.task,
          ...(ok.existing ? { agent: ok.existing.id } : {}),
          ...(name ? { name } : {}),
          engine: ok.engine,
          ...(ok.phase === 'plan' ? { phase: 'plan' as const } : {}),
          ...(args.issue ? { issue: args.issue } : {}),
          ...(args.direct ? { direct: true } : {}),
          goalId: ok.goalId,
        },
        {
          room: counted.room,
          who: ok.existing?.name ?? (name ? `a new agent, ${name}` : 'a crew agent'),
          full: ok.wait === 'full',
        },
      );
    }

    // The majordomo handing out a task for an issue answers the person's message about it. Queued work
    // the person (or the app) starts doesn't.
    if (args.issue) this.deps.time?.about(args.issue, !opts.queued || Boolean(opts.call));
    let existing = ok.existing;
    let making: (() => void) | undefined;
    if (existing) this.claimed.add(existing.id);
    // Linking a plan with no issue: its draft already holds the space, so the issue mustn't take another.
    const release = counted && !counted.link ? this.reserve(counted.room.id, counted.key) : undefined;
    try {
      // For the room, not an agent: a free one of its crew (claimed), else a new one while it's short.
      // What it counts as stays a new task's (countedAs without it): it was picked, not asked for.
      let held: HeldName | undefined;
      let helper: string | undefined;
      if (!existing && !name) {
        ({
          agent: existing,
          making,
          held,
          helper,
        } = opts.planner ??
        (await this.crewAgent(ok.room as Room, ok.engine, {
          issue: args.issue,
          work: ok.phase === 'work',
          urgent: opts.urgent,
        })));
        // A planner picked before the plan's other waits: it may have been given something since, or archived.
        const picked = opts.planner?.agent;
        if (picked) {
          const why = this.deps.agents.get(picked.id)
            ? this.notFree(picked, this.queuedFor(), true)
            : 'archived';
          if (why) throw new Error(`${picked.name} is ${why} now.`);
        }
        this.checkGoalAgents(ok.goalId, existing, opts.queued?.id);
      }
      return await this.handOver(args, {
        ...ok,
        existing,
        held,
        helper,
        queued: opts.queued,
        call: opts.call,
      });
    } finally {
      // A plan's planner is the plan's to let go (askAll): another hand-out may claim it after this one.
      if (existing && existing !== opts.planner?.agent) this.claimed.delete(existing.id);
      making?.();
      release?.();
    }
  }

  /** Refuses a new agent for a goal that has MAX_AGENTS_PER_GOAL; `existing` is fine if already on it. */
  private checkGoalAgents(goalId: string, existing: Agent | undefined, queuedId?: string): void {
    const { repos } = this.deps;
    const onGoal = new Set([
      ...repos.delegations.list({ goalId }).map((d) => d.workerAgentId),
      // Queued for a new agent: one more agent each (a plan, one per engine).
      ...repos.workQueue
        .list()
        .filter((q) => q.args.goalId === goalId && q.id !== queuedId)
        .flatMap((q) =>
          q.args.tool === 'plan' ? AVAILABLE_ENGINES.map((e) => `${q.id}:${e}`) : (q.args.agent ?? q.id),
        ),
    ]);
    if (!(existing && onGoal.has(existing.id)) && onGoal.size >= MAX_AGENTS_PER_GOAL) {
      throw new Error(
        `${MAX_AGENTS_PER_GOAL} agents are already on this goal. Give more work to one of them instead.`,
      );
    }
  }

  /** Holds space in a room while something is handed out there; returns what frees it. */
  private reserve(roomId: string, key: string): () => void {
    const reserved = this.reserved.get(roomId) ?? new Set<string>();
    // Already held (another hand-out of the same issue under way): the first holder frees it.
    if (reserved.has(key)) return () => undefined;
    reserved.add(key);
    this.reserved.set(roomId, reserved);
    return () => {
      reserved.delete(key);
      if (!reserved.size) this.reserved.delete(roomId);
    };
  }

  /**
   * Every check before a hand-out, throwing why it can't go. For a hand-out
   * that would count in a room (countedAs), `wait` says it should be queued
   * instead: the room is full, or other queued work there could start first.
   * Whether queued work could
   * start (announceFreeSlots, list_queue) uses the same checks, so the majordomo
   * is only told about work that would start.
   */
  private vet(args: DelegateArgs, opts: CheckOpts): Checked {
    const { agents, repos } = this.deps;
    const phase = args.phase ?? 'work';
    const lead = agents.lead();
    if (!lead) throw new Error('There is no majordomo.');
    const queuedAgent = opts.queued && agentOf(opts.queued);
    if (queuedAgent && !agents.get(queuedAgent)) {
      throw new Error(
        `The agent it was for was archived. Drop it and have the Majordomo hand ${opts.queued?.args.issue?.id ?? 'it'} out again.`,
      );
    }
    const room = args.room ? this.findRoom(args.room) : undefined;
    const existing = args.agent ? this.findWorker(args.agent) : undefined;
    opts.call?.about({ roomIds: room ? [room.id] : [], agentIds: existing ? [existing.id] : [] });
    if (!existing && !room) {
      throw new Error('Say which room the task is for (room), or which agent should do it (agent).');
    }
    if (existing && room && existing.roomId !== room.id) {
      throw new Error(
        `${existing.name} lives in ${this.roomName(existing)}, not ${room.name}: agents don't move between rooms. Use an agent in ${room.name} or leave out agent to create one there.`,
      );
    }

    if (existing && args.engine && existing.engine !== args.engine) {
      throw new Error(
        `${existing.name} runs on ${this.engineName(existing.engine)}, not ${this.engineName(args.engine)}. Leave out agent to have a new ${this.engineName(args.engine)} agent do it.`,
      );
    }
    const name = args.name?.trim();
    if (!existing && name) {
      // Queued work's own name is its to take.
      const taken = agents.nameTaken(name, { queuedId: opts.queued?.id });
      if (taken) throw new Error(taken);
    }
    if (!existing && args.engine) {
      const engine = this.deps.agents.engines().find((e) => e.id === args.engine);
      if (!engine) throw new Error(`${args.engine} isn't available.`);
      if (!engine.ready) throw new Error(`${engine.name} isn't ready: ${engine.detail}`);
    }

    if (phase === 'ask' && args.issue) {
      throw new Error(
        "A question isn't on an issue: leave out issue. To plan or work on one, use plan or delegate.",
      );
    }
    if (phase === 'work') {
      // Antigravity plans and researches; only Claude does the work.
      if (existing ? existing.engine !== 'claude' : args.engine && args.engine !== 'claude') {
        throw new Error(
          `Work goes to Claude agents only; ${existing?.name ?? 'Antigravity'} only plans and researches. Hand the work to the Claude agent that planned it.`,
        );
      }
      if (!args.direct && !this.planChosen(lead.id, args.issue, existing, room)) {
        throw new Error(
          `Work starts only once the person has seen a plan and replied (${args.issue ? `to ${args.issue.id}'s latest plan, by any agent of the room` : "to that agent's latest plan"}): use plan first, report back, then hand out the work after they answer (say which decision their message replies to, with about_issue), to the Claude agent that planned it if it's free (any other needs the chosen plan in full). For a short, direct command from the person, pass direct: true.`,
        );
      }
    }

    // Work runs on Claude only (checked above), so a new worker for it is Claude.
    const engine = existing?.engine ?? (phase === 'work' ? 'claude' : (args.engine ?? 'claude'));
    // Running delegations per engine, up to its cap: a full Claude doesn't stop Antigravity planning.
    const cap = agents.cap(engine);
    if (this.tasksOut(engine) >= cap) {
      const urgent =
        opts.urgent && args.issue
          ? `${args.issue.id} is Urgent in Linear, which takes it over a room's limit but never an engine's cap, so it waits on that: `
          : '';
      throw new Error(
        `${urgent}${cap} ${this.engineName(engine)} task${cap === 1 ? ' is' : 's are'} already out. Wait for one to finish (you'll get a message), or cancel one.`,
      );
    }

    if (existing) {
      if (agents.isBusy(existing.id) || this.occupied(existing.id) || this.claimed.has(existing.id)) {
        throw new Error(`${existing.name} is busy with something else. Pick another agent, or wait.`);
      }
      if (agents.isInTerminal(existing.id)) {
        throw new Error(
          `${existing.name}'s session is open in the terminal. Wait until the person closes it.`,
        );
      }
      // The agent is kept for its queued work: a plan for another issue would replace its latest plan,
      // which queued work planned as a draft (no issue) starts on (planChosen). A plan on the queued
      // issue itself is left to roomWait, which refuses it: it would start the issue counting.
      const waiting =
        phase === 'plan' &&
        repos.workQueue.list().find((q) => agentOf(q) === existing.id && q.args.issue?.id !== args.issue?.id);
      if (waiting) {
        throw new Error(
          `${existing.name} has ${this.queuedName(waiting, false, 'queued work on ')}: ask another agent, or drop that first (drop_queued).`,
        );
      }
      if (existing.helperFor && (phase === 'ask' || args.issue?.id !== existing.helperFor)) {
        throw new Error(
          `${existing.name} is a helper brought in for ${existing.helperFor}: it takes plans and work on that issue only, and is archived once it's done or released. Use another agent.`,
        );
      }
      if (this.blocked(existing.id)) {
        throw new Error(
          `${existing.name} ${BLOCKED_WHY}. Stop and ask the person how to go on. ${UNBLOCK_HOW}`,
        );
      }
      const kept = this.keptForPaused(existing.id);
      if (kept) throw new Error(`${existing.name} is ${kept}.`);
    }

    // Queued work counts toward its goal too, so queueing can't get round the caps.
    const goalId = opts.goalId ?? this.goalId(lead.id);
    const goalTasks = repos.delegations.list({ goalId });
    const goalQueued = repos.workQueue
      .list()
      .filter((q) => q.args.goalId === goalId && q.id !== opts.queued?.id);
    // A queued plan asks one agent per engine.
    const queuedTasks = goalQueued.reduce(
      (n, q) => n + (q.args.tool === 'plan' ? AVAILABLE_ENGINES.length : 1),
      0,
    );
    const used = goalTasks.length + queuedTasks;
    const needs = opts.tasks ?? 1;
    if (used + needs > MAX_TASKS_PER_GOAL) {
      throw new Error(
        `This goal has had or queued ${used} of its ${MAX_TASKS_PER_GOAL} tasks${needs > 1 ? `, and this needs ${needs}` : ''}. Stop here: report back to the person and ask before handing out more.`,
      );
    }
    // For a room's crew, which agent isn't known yet: dispatch checks once it's picked.
    if (existing || args.name?.trim() || !room) this.checkGoalAgents(goalId, existing, opts.queued?.id);

    // The limit on issues in flight in the room, last.
    const counted = this.countedAs(args, phase, existing ? agents.roomOf(existing) : room, existing, lead);
    const waits = counted ? this.roomWait(counted, args.issue, opts) : null;
    const starts = this.starts(counted?.room, args.issue);
    const wait = waits === 'over' ? null : waits;
    return { phase, engine, lead, room, existing, goalId, counted, wait, over: waits === 'over', starts };
  }

  /**
   * Whether handing out something on `issue` in `room` puts the issue in flight
   * there. By what's handed out already, not reservations: two hand-outs of a
   * new issue at once may both say so (startsNow is harmless twice), but one
   * that fails can't leave the other silent.
   */
  private starts(room: Room | undefined, issue: IssueRef | undefined): boolean {
    return Boolean(
      room &&
      issue &&
      !this.deps.repos.delegations.issuesInFlight(room.id).some((f) => f.issue?.id === issue.id),
    );
  }

  /**
   * What a hand-out counts as in its room, if anything: plans, and work on an
   * issue. A plan round's own hand-outs count as the round, which `plan`
   * checked and holds. A plan with no issue to an agent whose latest plan had
   * none joins that plan's draft (a follow-up question); otherwise it starts
   * one. A plan or work naming an issue, once the person replied to that plan
   * (planAnswered), links it to the issue.
   */
  private countedAs(
    args: DelegateArgs,
    phase: Delegation['phase'],
    room: Room | undefined,
    existing: Agent | undefined,
    lead: Agent,
  ): Checked['counted'] {
    if (!room || (args.planGroup && this.openGroups.has(args.planGroup))) return null;
    const lastPlan = existing && this.latestPlanOf(existing.id);
    // The agent's latest plan, if it has no issue yet: a follow-up naming one gives it that issue.
    const draftOf = lastPlan && !lastPlan.issue ? (lastPlan.draft ?? undefined) : undefined;
    // A plan or work naming an issue takes over that plan only once the person
    // replied to it (they chose it, or said what it's for): an unrelated new task
    // for the same agent mustn't.
    const link =
      lastPlan && draftOf && !args.planGroup && this.planAnswered(lead.id, lastPlan) ? draftOf : undefined;
    if (phase === 'plan') {
      if (args.issue) return { room, key: args.issue.id, ...(link ? { link } : {}) };
      const draft = (!args.planGroup && draftOf) || args.planGroup || randomUUID();
      return { room, key: inFlightKey({ issue: null, draft }), draft };
    }
    if (!args.issue) return null;
    return { room, key: args.issue.id, ...(link ? { link } : {}) };
  }

  /**
   * Whether a hand-out should wait in its room's queue: the room is full, or
   * other queued work there could start first. Never for what's already in
   * flight there, nor for an urgent issue: 'over' if that goes over the
   * room's limit. Throws if it's queued already, or if queued work being
   * started can't go yet.
   */
  private roomWait(
    counted: NonNullable<Checked['counted']>,
    issue: IssueRef | undefined,
    opts: CheckOpts,
  ): Checked['wait'] | 'over' {
    const { room, key, link } = counted;
    const flying = this.inFlightIn(room.id);
    if (flying.has(key) || (link && flying.has(inFlightKey({ issue: null, draft: link })))) return null;
    const others = this.deps.repos.workQueue.list(room.id).filter((q) => q.id !== opts.queued?.id);
    const already = issue && others.find((q) => q.args.issue?.id === issue.id);
    if (already) {
      throw new Error(
        `${issue.id} is already queued in ${room.name} (queued id ${already.id}). Use list_queue to see the queue.`,
      );
    }
    const full = this.full(room);
    if (opts.queued) {
      // The person may start any queued work, in any order, while there's space.
      if (full && !opts.anyway && !opts.urgent) {
        throw new Error(
          `${this.fullText(room)}. Wait for one to be done. To go over the limit, the person can ask the Majordomo to start it anyway.`,
        );
      }
      return full && !opts.anyway ? 'over' : null;
    }
    if (opts.urgent) return full ? 'over' : null;
    if (full) return 'full';
    // Earlier work that could start goes first; work that can't (its agent archived, say) doesn't hold the room.
    return others.some((q) => this.startable(q)) ? 'behind' : null;
  }

  /** Whether queued work would start now, as it is. */
  private startable(q: QueuedWork): boolean {
    return this.blockedBy(q) === null;
  }

  /** Why queued work wouldn't start now (its room being full included), or null. */
  private blockedBy(q: QueuedWork, opts: { anyway?: boolean } = {}): string | null {
    if (this.starting.has(q.id)) return 'It is starting.';
    // As last told: starting it asks again.
    const urgent = !!q.args.issue && this.deps.knownPriority?.(q.args.issue.id) === URGENT_PRIORITY;
    const how = { goalId: q.args.goalId, queued: q, anyway: opts.anyway, urgent };
    const vetted = (args: DelegateArgs) => {
      try {
        const ok = this.vet(args, how);
        // For no particular agent: a crew agent has to be free for it, or one may be added.
        // (Uncommitted changes that stop one switching branches only show as it starts.)
        return !ok.existing && !args.name?.trim() && ok.room
          ? this.noCrewFree(ok.room, ok.engine, undefined, { issue: args.issue, urgent })
          : null;
      } catch (err) {
        return (err as Error).message;
      }
    };
    if (q.args.tool !== 'plan') return vetted(this.argsOf(q.roomId, q.args));
    return this.planBlockedBy(q.args.task, q.roomId, q.args.issue, vetted);
  }

  /** Why a plan couldn't be handed out, or null: some engine that's ready must pass every check. */
  private planBlockedBy(
    task: string,
    roomId: string,
    issue: IssueRef | undefined,
    vetted: (args: DelegateArgs) => string | null,
  ): string | null {
    const ready = this.deps.agents.engines().filter((e) => e.ready);
    if (!ready.length) return 'No engine is ready to plan.';
    const why = ready.map((e) => vetted({ task, room: roomId, engine: e.id, phase: 'plan', issue }));
    return why.includes(null) ? null : (why[0] as string);
  }

  /** What queued `delegate` work was asked. */
  private argsOf(roomId: string, a: Exclude<QueuedArgs, { tool: 'plan' }>): DelegateArgs {
    return {
      task: a.task,
      room: roomId,
      agent: a.agent,
      name: a.name,
      engine: a.engine,
      phase: a.phase ?? 'work',
      issue: a.issue,
      direct: a.direct,
    };
  }

  /** The room is full (or has work waiting already): it waits in its queue for the person. */
  private enqueue(args: QueuedArgs, ctx: { room: Room; who: string; full: boolean }): string {
    const { agents, repos } = this.deps;
    const { room, who, full } = ctx;
    // It's still the person's message about the issue.
    if (args.issue) this.deps.time?.about(args.issue);
    const q = repos.workQueue.add(room.id, args);
    const lead = agents.lead();
    if (lead) {
      agents.note(lead.id, `Queued in ${room.name} (#${q.position}) for ${who}: ${gist(args.task)}`);
    }
    this.changed();
    return [
      full
        ? `${this.fullText(room)}, so this is queued instead (#${q.position} in its queue).`
        : `Work is already waiting in ${room.name}'s queue, so this is queued behind it (#${q.position}).`,
      `Queued id: ${q.id}`,
      `Tell the person it's queued. Don't hand it to another room or try again: you'll get a message when a slot is free for it, saying what to do then.`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async handOver(
    args: DelegateArgs,
    ctx: Checked & { queued?: QueuedWork; call?: ToolCall; held?: HeldName; helper?: string },
  ): Promise<string> {
    const { agents, repos } = this.deps;
    const { phase, engine, lead, room, existing, goalId } = ctx;
    const queuedId = ctx.queued?.id;
    // No name: create picks one (and holds it), so a hand-out alongside gets another; or takes the one held for it.
    let worker =
      existing ??
      (await agents.create(
        {
          roomId: (room as Room).id,
          ...(args.name?.trim() ? { name: args.name } : {}),
          engine,
          ...(ctx.helper ? { helperFor: ctx.helper } : {}),
        },
        { queuedId, held: ctx.held },
      ));
    ctx.call?.about({ agentIds: [worker.id] });
    // Work on an issue happens on Linear's branch for it.
    let branchNote = '';
    // Where the branch came from, when the remote couldn't be reached: for the agent, and the majordomo to pass on.
    let fallback: string | undefined;
    if (phase === 'work' && args.issue?.branch && worker.branch !== args.issue.branch) {
      const used = await agents.useBranch(worker.id, args.issue.branch);
      worker = used.agent;
      fallback = used.note;
      if (worker.branch === args.issue.branch) {
        branchNote = `\n\nYour worktree is now on the branch "${worker.branch}", Linear's branch for ${args.issue.id}.${fallback ? ` ${fallback} Once it can be reached, merge in any work the remote has on it before you push.` : ''}`;
      } else if (!worker.worktreePath && agents.roomOf(worker)?.repos.length) {
        // A workspace agent switches its attached repos' worktrees itself, as its prompt says (repoWorktreesPrompt).
        branchNote = `\n\nLinear's branch for ${args.issue.id} is "${args.issue.branch}".`;
      }
    }

    // Fetched while the worker is still claimed: once its delegation is written, it could be stopped before the send.
    const issueNote = await this.issueNow(args.issue);
    // A new task: what it says from here belongs to that, not to the one before.
    this.passOwed(worker);
    this.ended.delete(worker.id);
    this.caughtUp(worker.id);
    // Its session is taken to be for the issue it was last handed work on; another issue starts afresh.
    const sessionIssue = repos.delegations.list({ workerAgentId: worker.id }).find((x) => x.issue)?.issue;
    // A plan with no issue it follows (linked here) is what its session is on, whatever came before.
    const newIssue =
      args.issue && sessionIssue && sessionIssue.id !== args.issue.id && !ctx.counted?.link
        ? args.issue.id
        : undefined;
    // Queued work leaves the queue as its delegation is written: a quit between can't leave both.
    const d = repos.db.transaction(() => {
      if (ctx.queued) repos.workQueue.remove(ctx.queued.id);
      // The plan with no issue this work follows: from its hand-out on, it's this issue.
      if (ctx.counted?.link && args.issue) repos.delegations.giveIssue(ctx.counted.link, args.issue);
      return repos.delegations.create({
        leadAgentId: lead.id,
        workerAgentId: worker.id,
        goalId,
        task: args.task,
        phase,
        planGroup: args.planGroup,
        issue: args.issue,
        // A plan round's hand-outs aren't counted here (countedAs): its draft is its group.
        draft: phase === 'plan' && !args.issue ? (ctx.counted?.draft ?? args.planGroup) : undefined,
      });
    })();
    this.changed();
    try {
      await agents.send(worker.id, `${args.task}${branchNote}${issueNote}\n\n${NOTE[phase]}`, {
        from: MAJORDOMO_NAME,
        newIssue,
      });
    } catch (err) {
      // It never got going: the majordomo hears from this throw.
      repos.delegations.finish(d.id, 'failed', (err as Error).message);
      repos.delegations.markReported([d.id], Date.now());
      // Its session may still report why (an error the send raced): that's this task's too.
      this.endedTask(worker.id, 'failed');
      // It never started: back in its place in the queue, as it was. Only an agent made by
      // name for it is kept for it (a retry mustn't make another of that name); one picked
      // from the crew isn't: another may be free first. Not if its room went meanwhile:
      // the send error is what counts. A queued plan started if another planner of its round did.
      if (ctx.queued && !(args.planGroup && this.sentGroups.has(args.planGroup))) {
        const args =
          !existing && ctx.queued.args.tool !== 'plan' && ctx.queued.args.name
            ? { ...ctx.queued.args, agent: worker.id }
            : ctx.queued.args;
        try {
          repos.workQueue.restore({ ...ctx.queued, args });
        } catch {
          // Its room was removed.
        }
      }
      this.changed();
      throw err;
    }
    if (args.planGroup) this.sentGroups.add(args.planGroup);
    const roomName = this.roomName(worker);
    const asked = { plan: 'Asked for a plan from', ask: 'Asked', work: 'Delegated to' }[phase];
    agents.note(
      lead.id,
      `${phase === 'work' ? 'Handed to' : asked} ${worker.name} in ${roomName}: ${gist(args.task)}`,
      worker.id,
    );
    return [
      `${asked} ${worker.name} (${this.engineName(worker.engine)}) in ${roomName}${worker.branch ? ` (branch ${worker.branch})` : ''}.`,
      ctx.helper
        ? `${worker.name} is a helper brought in for ${ctx.helper}, as ${roomName}'s crew had none free: it takes tasks on ${ctx.helper} only, and is archived once it's done or released. Tell the person.`
        : '',
      fallback ? `${fallback} ${worker.name} has been told; tell the person.` : '',
      `Delegation id: ${d.id}`,
      // A plan round says these once, for all its planners (plan).
      ctx.over && ctx.counted && args.issue && !args.planGroup ? overLimit(ctx.counted.room, args.issue) : '',
      ctx.starts && args.issue && !args.planGroup ? startsNow(args.issue) : '',
      "You'll get a message here when it's done.",
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Asks a Claude and an Antigravity agent in the room to plan the task, each
   * on its own: free agents of its crew (crewAgent).
   */
  async plan(args: { task: string; room: string; issue?: IssueRef }, given: CheckOpts = {}): Promise<string> {
    const room = this.findRoom(args.room);
    given.call?.about({ roomIds: [room.id] });
    if (given.call) this.checkInstructs({ issue: args.issue ?? null, draft: null }, undefined, args.task);
    const opts = { ...given, urgent: given.urgent ?? (await this.urgent(args.issue)) };
    const planGroup = randomUUID();
    // The round counts once in the room: as its issue, or as a draft (its group) with none.
    const counted = {
      room,
      key: args.issue ? args.issue.id : inFlightKey({ issue: null, draft: planGroup }),
    };
    const waits = this.roomWait(counted, args.issue, opts);
    const wait = waits === 'over' ? null : waits;
    if (wait) {
      // Queued only if it could go once there's space: delegate's checks (goal caps, engines) first.
      const blocked = this.planBlockedBy(args.task, room.id, args.issue, (a) => {
        try {
          this.vet(a, { goalId: opts.goalId, tasks: AVAILABLE_ENGINES.length });
          return null;
        } catch (err) {
          return (err as Error).message;
        }
      });
      if (blocked) throw new Error(blocked);
      const lead = this.deps.agents.lead();
      return this.enqueue(
        {
          tool: 'plan',
          task: args.task,
          ...(args.issue ? { issue: args.issue } : {}),
          goalId: opts.goalId ?? (lead ? this.goalId(lead.id) : 'none'),
        },
        { room, who: 'planners', full: wait === 'full' },
      );
    }
    const starts = this.starts(room, args.issue);
    const out: string[] = [];
    let asked = 0;
    // Until every agent is asked, a fast (or failed) first plan mustn't look like the whole group.
    this.openGroups.add(planGroup);
    // Checked with no await since: held until every planner is asked.
    const release = this.reserve(room.id, counted.key);
    try {
      await this.askAll(args, room, planGroup, out, () => asked++, opts);
    } finally {
      release();
      this.openGroups.delete(planGroup);
      this.sentGroups.delete(planGroup);
    }
    // Nothing asked: this throw is the whole answer, without a "plans are in" too.
    if (!asked) throw new Error(out.join('\n'));
    const group = this.deps.repos.delegations.group(planGroup);
    if (group.length && group.every((g) => g.status !== 'running')) this.report(group.at(-1)!.id);
    if (waits === 'over' && args.issue) out.push(overLimit(room, args.issue));
    if (starts && args.issue) out.push(startsNow(args.issue));
    out.push(asked > 1 ? "You'll get one message when all the plans are in." : '');
    return out.filter(Boolean).join('\n\n');
  }

  private async askAll(
    args: { task: string; issue?: IssueRef },
    room: Room,
    planGroup: string,
    out: string[],
    asked: () => void,
    opts: CheckOpts,
  ): Promise<void> {
    const planners = new Map<EngineId, { name: string; planner: CrewPick }>();
    try {
      for (const engine of AVAILABLE_ENGINES) {
        const ready = this.deps.agents.engines().find((e) => e.id === engine);
        if (!ready?.ready) {
          out.push(
            `${ready?.name ?? engine} isn't ready (${ready?.detail ?? 'not set up'}), so it isn't planning.`,
          );
          continue;
        }
        try {
          // For the room: a free crew agent of the engine plans it, else a new one.
          planners.set(engine, {
            name: ready.name,
            planner: await this.crewAgent(room, engine, {
              issue: args.issue,
              work: false,
              urgent: opts.urgent,
            }),
          });
        } catch (err) {
          out.push(`${ready.name} couldn't be asked: ${(err as Error).message}`);
        }
      }
      // Every new planner's name before any is asked: with one missing (offline,
      // none on standby) the whole plan fails, rather than go out to one planner.
      for (const [engine, { planner }] of planners) {
        if (!planner.agent) planner.held = await this.deps.agents.holdName(engine);
      }
      for (const [engine, { name, planner }] of planners) {
        try {
          out.push(
            await this.dispatch(
              { task: args.task, room: room.id, engine, phase: 'plan', issue: args.issue, planGroup },
              { ...opts, planner },
            ),
          );
          asked();
        } catch (err) {
          out.push(`${name} couldn't be asked: ${(err as Error).message}`);
        }
      }
    } finally {
      // Any not used: an agent not given the plan, or a name no agent got.
      for (const { planner } of planners.values()) {
        if (planner.agent) this.claimed.delete(planner.agent.id);
        planner.making?.();
        planner.held?.release();
      }
    }
  }

  /** Its last few tasks failed: the person should look before it gets more. */
  private blocked(agentId: string): boolean {
    return this.deps.repos.delegations.blocked(agentId, MAX_FAILURES_IN_A_ROW);
  }

  /** How many agents of the engine the room keeps (crewSize); null: as many as it has. */
  private crewSizeOf(room: Room, engine: EngineId): number | null {
    return crewSize(room, engine, this.deps.issueLimit?.() ?? DEFAULT_ROOM_LIMIT);
  }

  /** The room's agents of the engine: its crew, and any made beyond it (not helpers: they're outside it). */
  private crewOf(room: Room, engine: EngineId): Agent[] {
    return this.workers().filter((a) => a.roomId === room.id && a.engine === engine && !a.helperFor);
  }

  /** The room's helpers of the engine brought in for the issue. */
  private helpersOf(room: Room, engine: EngineId, issue: IssueRef | undefined): Agent[] {
    if (!issue) return [];
    return this.workers().filter(
      (a) => a.roomId === room.id && a.engine === engine && a.helperFor === issue.id,
    );
  }

  /**
   * The urgent issue a helper would be brought in for: the person's setting
   * allows it, and the issue has none of the engine in the room yet (or being
   * made): one per issue, so a busy or blocked one waits like the crew.
   */
  private helperFor(
    room: Room,
    engine: EngineId,
    task: { issue?: IssueRef; urgent?: boolean },
  ): string | undefined {
    const { issue } = task;
    if (!task.urgent || !issue || !this.deps.urgentHelpers?.()) return undefined;
    if (this.helpersOf(room, engine, issue).length || this.making.has(helperKey(room, engine, issue)))
      return undefined;
    return issue.id;
  }

  /**
   * Counts an agent being made for the room's crew (or, given `issue`, as that
   * issue's helper) until it exists (or fails); returns what stops that.
   */
  private startMaking(room: Room, engine: EngineId, issue?: IssueRef): () => void {
    const key = issue ? helperKey(room, engine, issue) : `${room.id}:${engine}`;
    this.making.set(key, (this.making.get(key) ?? 0) + 1);
    let counted = true;
    // Once only: a plan's planner is let go by its hand-out and by the plan (askAll).
    return () => {
      if (!counted) return;
      counted = false;
      const n = (this.making.get(key) ?? 1) - 1;
      if (n > 0) this.making.set(key, n);
      else this.making.delete(key);
    };
  }

  /** Agents queued work waits for. */
  private queuedFor(): Set<string> {
    return new Set(this.deps.repos.workQueue.list().flatMap((q) => agentOf(q) ?? []));
  }

  /**
   * Why the agent can't take a task (or be archived) now, or null. Queued work
   * kept for it counts: a task for something else would stop that from starting.
   * `claimedOk`: being handed a task is the caller's own claim.
   */
  private notFree(agent: Agent, queuedFor: Set<string>, claimedOk = false): string | null {
    const { agents } = this.deps;
    if (agents.isBusy(agent.id)) return 'working';
    if (this.occupied(agent.id)) return 'waiting on its background work';
    if (!claimedOk && this.claimed.has(agent.id)) return 'being handed a task';
    if (this.retiring.has(agent.id)) return 'being archived';
    if (agents.isInTerminal(agent.id)) return 'open in the terminal';
    if (agents.isResetting(agent.id)) return 'starting a fresh session';
    if (queuedFor.has(agent.id)) return 'kept for its queued work';
    return this.keptForPaused(agent.id);
  }

  /** Why the agent takes no other task: its paused task carries on with it. */
  private keptForPaused(agentId: string): string | null {
    const paused = this.pausedTaskOf(agentId);
    if (!paused) return null;
    return `kept for its paused task (delegation ${paused.id}), which carries on ${paused.resumeAt ? `at about ${localTime(paused.resumeAt)}` : 'later'}; ${FREE_PAUSED}`;
  }

  /** It planned or worked on something in flight in its room (by inFlightKey), other than `except`. */
  private holdsInFlight(agent: Agent, inFlight: Set<string>, except?: string): boolean {
    return this.deps.repos.delegations.list({ workerAgentId: agent.id }).some((d) => {
      if (!d.issue && !d.draft) return false;
      const key = inFlightKey(d);
      return key !== except && inFlight.has(key);
    });
  }

  /** When it last got a task (else when it was made). */
  private lastUsed(agent: Agent): number {
    return this.deps.repos.delegations.list({ workerAgentId: agent.id })[0]?.createdAt ?? agent.createdAt;
  }

  /**
   * The room's crew agents of the engine (and helpers for the issue) free for a
   * task, best first: for work on an issue's branch, one already on it; then one
   * that worked on the issue; then one holding nothing else in flight; then the
   * least recently used.
   */
  private freeCrew(room: Room, engine: EngineId, issue: IssueRef | undefined, work: boolean): Agent[] {
    const queuedFor = this.queuedFor();
    const inFlight = new Set(this.deps.repos.delegations.issuesInFlight(room.id).map(inFlightKey));
    const rank = (a: Agent): number[] => [
      work && issue?.branch && a.branch === issue.branch ? 0 : 1,
      issue && this.deps.repos.delegations.list({ workerAgentId: a.id }).some((d) => d.issue?.id === issue.id)
        ? 0
        : 1,
      this.holdsInFlight(a, inFlight, issue?.id) ? 1 : 0,
      this.lastUsed(a),
    ];
    const byRank = (x: number[], y: number[]) => x.reduce((c, v, i) => c || v - (y[i] ?? 0), 0);
    return [...this.crewOf(room, engine), ...this.helpersOf(room, engine, issue)]
      .filter((a) => !this.notFree(a, queuedFor) && !this.blocked(a.id))
      .map((a) => ({ a, rank: rank(a) }))
      .sort((x, y) => byRank(x.rank, y.rank))
      .map((x) => x.a);
  }

  /**
   * The best free agent of the room's crew for a task (freeCrew), claimed for
   * it: the caller lets it go. Without one, a new one is to be made (while the
   * crew is short, or with no limit), counted toward the crew until `making` is
   * called. With none free and the crew full, a helper for an urgent issue
   * (helperFor), else it throws. One that would have to switch branches for
   * the work is passed over if it has uncommitted changes.
   */
  private async crewAgent(
    room: Room,
    engine: EngineId,
    task: { issue?: IssueRef; work: boolean; urgent?: boolean },
  ): Promise<CrewPick> {
    const dirty = new Map<string, string>();
    for (const a of this.freeCrew(room, engine, task.issue, task.work)) {
      // Taken or archived meanwhile, while an earlier one's changes were checked.
      if (!this.deps.agents.get(a.id) || this.notFree(a, this.queuedFor())) continue;
      const branch = task.work ? task.issue?.branch : undefined;
      if (!branch || !agentWorktrees(a).length || a.branch === branch) {
        this.claimed.add(a.id);
        return { agent: a };
      }
      // Held while its changes are checked, so no other hand-out takes it.
      this.claimed.add(a.id);
      const files = await this.switchBlockers(a, room, branch).catch(() => null);
      // It may have been given something else meanwhile (the person wrote to it, say), or archived.
      if (files?.length === 0 && this.deps.agents.get(a.id) && !this.notFree(a, this.queuedFor(), true)) {
        return { agent: a };
      }
      this.claimed.delete(a.id);
      if (files === null) dirty.set(a.id, "couldn't have its worktree checked for changes");
      else if (files.length) dirty.set(a.id, 'has uncommitted changes');
    }
    const why = this.noCrewFree(room, engine, dirty, task);
    if (why) throw new Error(why);
    // None free and the crew full (noCrewFree let it through for the urgent issue): outside the crew, so not counted toward it.
    const helper = this.crewFull(room, engine) === null ? undefined : this.helperFor(room, engine, task);
    // Counted from now too, so a hand-out alongside makes no second helper.
    if (helper) return { helper, making: this.startMaking(room, engine, task.issue) };
    // Counted from now, with no await between: a hand-out alongside sees the crew this one makes.
    return { making: this.startMaking(room, engine) };
  }

  /**
   * Uncommitted files in the worktrees the agent would switch to `branch`: its
   * own, or a workspace agent's worktrees of attached repos not on it yet (one
   * of a repo detached since stays only for its changes, and isn't switched).
   */
  private async switchBlockers(a: Agent, room: Room, branch: string): Promise<string[]> {
    if (a.worktreePath) return uncommittedFiles(a.worktreePath);
    const lists = await Promise.all(
      readableRepoWorktrees(a)
        .filter((w) => isAttached(room, w.repo))
        .map(async (w) => ((await currentBranch(w.path)) === branch ? [] : uncommittedFiles(w.path))),
    );
    return lists.flat();
  }

  /**
   * The room's crew size for the engine once it has that many (agents being
   * made for it count), else null: one may be added.
   */
  private crewFull(room: Room, engine: EngineId): number | null {
    const need = this.crewSizeOf(room, engine);
    const have = this.crewOf(room, engine).length + (this.making.get(`${room.id}:${engine}`) ?? 0);
    return need !== null && have >= need ? need : null;
  }

  /**
   * Why no agent of the room's crew (or helper for the task's issue) can take a
   * task and none may be added, or null. `dirty`: why agents were passed over
   * that would have had to switch branches (uncommitted changes, or a worktree
   * that couldn't be checked). For an urgent issue a helper may be added
   * (helperFor), so that's null too.
   */
  private noCrewFree(
    room: Room,
    engine: EngineId,
    dirty = new Map<string, string>(),
    task: { issue?: IssueRef; urgent?: boolean } = {},
  ): string | null {
    const need = this.crewFull(room, engine);
    if (need === null) return null;
    const crew = [...this.crewOf(room, engine), ...this.helpersOf(room, engine, task.issue)];
    const queuedFor = this.queuedFor();
    const why = (a: Agent): string | null => {
      const passed = dirty.get(a.id);
      if (passed) return `${passed}, so it can't switch to the issue's branch`;
      const busy = this.notFree(a, queuedFor);
      if (busy) return `is ${busy}`;
      return this.blocked(a.id) ? BLOCKED_WHY : null;
    };
    const busy = crew.map((a) => ({ a, why: why(a) }));
    if (busy.some((b) => b.why === null)) return null;
    const blocked = busy.some((b) => b.why === BLOCKED_WHY);
    // A blocked agent is the person's to look at first, so no helper goes round it.
    if (!blocked && this.helperFor(room, engine, task)) return null;
    const kind = this.engineName(engine);
    const off =
      task.urgent && task.issue && !this.deps.urgentHelpers?.()
        ? ` (${task.issue.id} is Urgent in Linear, but bringing in a helper agent for urgent work is off in the person's Settings.)`
        : '';
    return `${room.name} keeps ${need} ${kind} agent${need === 1 ? '' : 's'} (its crew), and none is free for this: ${busy.map((b) => `${b.a.name} ${b.why}`).join('; ')}. Try again once one is free, or ask the person whether to add another ${kind} agent to ${room.name}; if they say yes, pass name to make one.${off}${blocked ? ` ${UNBLOCK_HOW}` : ''}`;
  }

  /**
   * Per engine, the room's agents it could do without (for the person to
   * archive): `surplus` is how many it has over its crew size, `agents` the
   * ones free and holding nothing in flight there, least recently used first.
   * None with no limit.
   */
  spareIn(roomId: string): Array<{ surplus: number; agents: Agent[] }> {
    const room = this.deps.rooms.get(roomId);
    if (!room) return [];
    const queuedFor = this.queuedFor();
    const inFlight = new Set(this.deps.repos.delegations.issuesInFlight(room.id).map(inFlightKey));
    const engines = new Set(this.workers().flatMap((a) => (a.roomId === room.id ? [a.engine] : [])));
    return [...engines].flatMap((engine) => {
      const need = this.crewSizeOf(room, engine);
      const crew = this.crewOf(room, engine);
      if (need === null || crew.length <= need) return [];
      const agents = crew
        .filter(
          (a) =>
            !this.notFree(a, queuedFor) &&
            this.deps.repos.delegations.list({ workerAgentId: a.id, status: 'running' }).length === 0 &&
            !this.holdsInFlight(a, inFlight),
        )
        .sort((x, y) => this.lastUsed(x) - this.lastUsed(y));
      return agents.length ? [{ surplus: crew.length - need, agents }] : [];
    });
  }

  /** The agent's latest plan, if it has had one. */
  private latestPlanOf(workerId: string): Delegation | undefined {
    return this.deps.repos.delegations.list({ workerAgentId: workerId }).find((d) => d.phase === 'plan');
  }

  /**
   * Whether work may start (vet), short of a direct command: the person replied
   * to a plan for it (planAnswered). On an issue: the latest plan on it by any
   * agent of the room, archived ones too, so the work may go to another agent
   * than its planner, or to its planner after it planned something else; or
   * the agent's own latest plan, if that has no issue yet (the work names it:
   * countedAs). With no issue: the agent's own latest plan.
   */
  private planChosen(
    leadId: string,
    issue: IssueRef | undefined,
    existing: Agent | undefined,
    room: Room | undefined,
  ): boolean {
    const own = existing && this.latestPlanOf(existing.id);
    if (!issue) return !!own && this.planAnswered(leadId, own);
    const roomId = existing?.roomId ?? room?.id;
    const plan = roomId ? this.deps.repos.delegations.latestPlan(issue.id, roomId) : undefined;
    if (plan && this.planAnswered(leadId, plan)) return true;
    return !!own && !own.issue && this.planAnswered(leadId, own);
  }

  /**
   * The plan is done (for a plan group, any of them: the issue's latest plan
   * may be the other planner's, which failed or paused), and the person has
   * written to the majordomo since its
   * reply about it (for a plan group, the comparison of all of them) ended, so
   * they could have read it: a message typed while it was still writing
   * doesn't count, except an answer from the plan's own card (answersAsLastAsked).
   * Or they've written to one of its planners since, while its decision waited. The
   * message must be about this plan: it answers or replies to the plan's
   * decision (its card, about_issue, decided). Once that's closed (they
   * dismissed it, say), one about its room will do, or about its issue, as
   * the majordomo said this turn. What a message from before links were kept
   * was about isn't known, so any counts. An ask_papa answer counts only if it
   * closed the plan's decision: else it may be about something else (like which
   * Harvest project).
   */
  private planAnswered(leadId: string, planned: Delegation): boolean {
    const { repos } = this.deps;
    const group = planned.planGroup ? repos.delegations.group(planned.planGroup) : [planned];
    if (!group.some((g) => g.status === 'done')) return false;
    if (group.some((g) => g.reportedAt === null)) return false;
    const reached = Math.max(...group.map((g) => g.reportedAt ?? Infinity));
    // In transcript order, not by time: a report can arrive in the same
    // millisecond the reply before it ends. It starts a reply of its own, or
    // shares one with reports that waited in the majordomo's queue with it:
    // either way the next turn end is the reply that showed it.
    const msgs = repos.messages.list(leadId);
    const report = msgs.findLastIndex(
      (m) => m.body.type === 'user' && Boolean(m.body.from) && m.createdAt <= reached,
    );
    const replied = msgs.findIndex((m, i) => i > report && m.body.type === 'turn_end');
    if (report < 0 || replied < 0) return false;
    const shown = msgs[replied]!.createdAt;
    // The plan's decision: asked about one of these plans as handed out, or about its issue in its room.
    const roomId = repos.agents.get(planned.workerAgentId)?.roomId;
    const aboutThis = (decisionId: string) => {
      const d = repos.needsYou.get(decisionId);
      if (d?.kind !== 'decision') return false;
      if (d.handOut && group.some((g) => g.id === d.handOut)) return true;
      return d.room?.id === roomId && !!d.issue && d.issue.id === planned.issue?.id;
    };
    const waiting = this.deps.decisions?.open().some((d) => aboutThis(d.id));
    const latest = repos.messages.latest(leadId, 'fromPerson')?.id;
    const said = !waiting && this.said.message.has(inFlightKey(planned));
    const since = repos.links.since();
    if (
      repos.links
        .forAgent(leadId)
        .some((l) => l.role === 'settles' && l.at >= shown && !!l.decisionId && aboutThis(l.decisionId))
    )
      return true;
    // Said to a planner instead, in its own chat.
    const planners = new Set(group.map((g) => g.workerAgentId));
    if (
      [...planners].some((id) =>
        repos.links
          .forAgent(id)
          .some((l) => l.role !== 'asks' && l.at >= shown && !!l.decisionId && aboutThis(l.decisionId)),
      )
    )
      return true;
    // Written after it was shown: one queued while it was still writing arrives later, but doesn't count.
    return msgs.slice(replied + 1).some((m) => {
      if (m.body.type !== 'user' || m.body.from) return false;
      const links = repos.links.of(m.id);
      if (
        writtenAt(m) < shown &&
        !links.some(
          (l) => !!l.decisionId && aboutThis(l.decisionId) && this.answersAsLastAsked(m, l.decisionId),
        )
      )
        return false;
      if (links.some((l) => (l.decisionId ? aboutThis(l.decisionId) : !waiting && l.roomId === roomId)))
        return true;
      if (links.some((l) => l.role === 'answers')) return false;
      return m.createdAt < since || (said && m.id === latest);
    });
  }

  /** Whether the issue is Urgent in Linear (deps.priority); not when Linear can't say. */
  private async urgent(issue: IssueRef | undefined): Promise<boolean> {
    if (!issue || !this.deps.priority) return false;
    const priority = await this.deps.priority(issue.id).catch(() => null);
    return priority === URGENT_PRIORITY;
  }

  /**
   * Archives each helper (Agent.helperFor) whose issue is no longer in flight
   * in its room (done or released; one being handed out is reserved, so it
   * counts), once it's free. One that can't be (uncommitted changes, say) is
   * kept, and the majordomo told once, to ask the person. Run whenever issues
   * in flight or agents change (app.ts's roomsChanged).
   */
  retireHelpers(): void {
    const { agents } = this.deps;
    const queuedFor = this.queuedFor();
    for (const a of this.workers()) {
      if (!a.helperFor || !a.roomId || this.retiring.has(a.id) || this.keptHelpers.has(a.id)) continue;
      if (this.inFlightIn(a.roomId).has(a.helperFor)) continue;
      if (this.notFree(a, queuedFor) || this.runningDelegation(a.id)) continue;
      const issueId = a.helperFor;
      this.retiring.add(a.id);
      agents
        .archive(a.id)
        .then(
          () => {
            const lead = agents.lead();
            if (lead)
              agents.note(
                lead.id,
                `Archived ${a.name}, the helper brought in for ${issueId}: it's no longer in flight in ${this.roomName(a)}.`,
              );
          },
          (err: Error) => {
            if (!agents.get(a.id)) return;
            this.keptHelpers.add(a.id);
            if (this.toldKept.has(a.id)) return;
            this.toldKept.add(a.id);
            this.tellLead(
              a,
              `${a.name}, the helper brought in for ${issueId} in ${this.roomName(a)}, wasn't archived now that ${issueId} is no longer in flight: ${err.message} Ask the person what to do with it (they can archive it from its menu).`,
            );
          },
        )
        .finally(() => this.retiring.delete(a.id));
    }
  }

  check(delegationId: string) {
    const d = this.requireDelegation(delegationId);
    const worker = this.deps.agents.get(d.workerAgentId);
    const latest = worker ? this.deps.agents.lastReply(worker.id) : null;
    return {
      status: d.status,
      task: gist(d.task),
      agent: worker?.name ?? '(archived)',
      agentStatus: worker?.status ?? null,
      latestReply: latest ? clip(latest, 2000) : null,
      // The task stays open while these run.
      backgroundWork: worker ? this.deps.agents.backgroundTasks(worker.id).map((t) => t.description) : [],
      permissionPrompts: worker ? this.openPrompts(worker.id) : [],
    };
  }

  async collect(delegationId: string, opts: { full?: boolean } = {}) {
    const d = this.requireDelegation(delegationId);
    const worker = this.deps.agents.get(d.workerAgentId);
    // Already in the majordomo's context from the report: sending it again only doubles it.
    const inReport = d.reportedAt !== null && d.resultText !== null && (!d.planGroup || d.status === 'done');
    return {
      status: d.status,
      agent: worker?.name ?? '(archived)',
      answer:
        inReport && !opts.full
          ? '(In the report you got. Pass full: true for it again.)'
          : (d.resultText ?? (worker ? this.deps.agents.lastReply(worker.id) : null)),
      branch: worker?.branch ?? null,
      worktree: worker?.worktreePath ?? null,
      ...(worker?.repoWorktrees.length ? { repoWorktrees: worker.repoWorktrees } : {}),
      uncommittedFiles: worker ? await agentUncommitted(worker).catch(() => []) : [],
    };
  }

  async cancel(delegationId: string): Promise<string> {
    const d = this.requireDelegation(delegationId);
    if (d.status === 'paused') {
      // Not running: nothing to interrupt. It just won't carry on.
      this.deps.repos.delegations.endPaused(d.id, 'cancelled');
      this.endedTask(d.workerAgentId, 'cancelled');
      // A plan group may have been waiting on it.
      this.report(d.id, { quiet: !d.planGroup });
      this.changed();
      this.scheduleResume();
      return `Cancelled the paused ${NOUN[d.phase]}: it won't carry on.`;
    }
    if (d.status !== 'running') return `That delegation already ended (${d.status}).`;
    this.letGo(d.workerAgentId);
    this.deps.repos.delegations.finish(d.id, 'cancelled', null);
    this.endedTask(d.workerAgentId, 'cancelled');
    // A plan group may have been waiting on it. Before the interrupt is awaited,
    // so another plan ending meanwhile can't report too.
    this.report(d.id, { quiet: !d.planGroup });
    this.changed();
    const worker = this.deps.agents.get(d.workerAgentId);
    if (worker) await this.deps.agents.interrupt(worker.id);
    return `Cancelled. ${worker?.name ?? 'The agent'} was interrupted.`;
  }

  /**
   * The person pauses a task until its engine's usage limit resets (the
   * 5-hour one, or the last used-up one): it's interrupted, stopping its
   * background work, and carries on then as a task paused at the limit does.
   */
  async pause(delegationId: string): Promise<string> {
    const { agents, repos } = this.deps;
    const d = this.requireDelegation(delegationId);
    if (d.status !== 'running') return `That delegation isn't running (${d.status}).`;
    const worker = agents.get(d.workerAgentId);
    if (!worker) throw new Error(`Delegation ${d.id}'s agent is gone.`);
    const now = Date.now();
    const at =
      this.usedUpUntil(worker.engine, now) ??
      this.liveLimits(worker.engine, now).find((l) => l.window === '5-hour')?.resetsAt;
    if (!at) {
      throw new Error(
        `${this.engineName(worker.engine)} hasn't reported when its usage limit resets, so there's no time to carry on at. Tell the person; they can cancel it instead.`,
      );
    }
    this.letGo(worker.id);
    repos.delegations.finish(d.id, 'paused', this.newReply(worker.id) ?? null, at);
    this.endedTask(worker.id, 'paused');
    this.changed();
    this.scheduleResume();
    // Its turn's end finds no running task: nothing more is reported for it.
    await agents.interrupt(worker.id);
    return `Paused ${worker.name}'s ${NOUN[d.phase]} (delegation ${d.id}). It carries on at about ${localTime(at)}, when ${this.engineName(worker.engine)}'s usage limit resets; you'll get a message then.`;
  }

  /** The agent's paused task carries on now: the person's, from its menu. The majordomo hears, as it didn't ask. */
  resumeTaskOf(agentId: string): string {
    const worker = this.deps.agents.get(agentId);
    if (!worker || worker.role === 'lead') throw new Error('No such agent.');
    const d = this.requirePausedTaskOf(worker);
    const out = this.resumeNow(d.id);
    this.toldResumed([d], 'The person had paused work carry on now, before the usage limit reset');
    return out;
  }

  /** A paused task carries on now, not when the limit resets. */
  resumeNow(delegationId: string): string {
    const d = this.requireDelegation(delegationId);
    if (d.status !== 'paused') return `That delegation isn't paused (${d.status}).`;
    const worker = this.deps.agents.get(d.workerAgentId);
    if (!worker) throw new Error(`Delegation ${d.id}'s agent is gone.`);
    const why = this.whyNotResume(worker);
    if (why) throw new Error(`${worker.name} can't carry on now: ${why}. Try again once that ends.`);
    if (!this.carryOn(d, worker)) throw new Error("That delegation isn't paused any more.");
    this.changed();
    this.scheduleResume();
    return `${worker.name} carries on with its ${NOUN[d.phase]} (delegation ${d.id}). You'll get a message when it's done.`;
  }

  /**
   * The plan or question you handed the agent, which should change nothing:
   * approving a planner's tools could start work before the person chose, and
   * an agent answering a question needs only to read.
   */
  private readOnly(agentId: string): Exclude<Delegation['phase'], 'work'> | undefined {
    const running = this.deps.repos.delegations.list({ workerAgentId: agentId, status: 'running' });
    const d = running.find((x) => x.phase !== 'work');
    return d && d.phase !== 'work' ? d.phase : undefined;
  }

  /**
   * A worker on a task you handed out waits on a tool prompt the majordomo
   * may answer: tell it. Others wait for the person (see notYours).
   */
  private promptOpened(p: OpenPermission): void {
    if (p.questions) return this.questionAsked(p, p.questions);
    const { agents } = this.deps;
    if (this.notYours(p)) return;
    const d = this.runningDelegation(p.agentId);
    const lead = d && agents.get(d.leadAgentId);
    if (!d || !lead) return;
    const text = [
      `${p.agentName} is waiting on a tool permission prompt in delegation ${d.id}: ${p.title ?? p.tool}.`,
      p.reason ? `Why auto mode asks: ${p.reason}` : '',
      `Request id: ${p.requestId}. Input: ${clip(JSON.stringify(p.input) ?? '', 1500)}`,
      'Answer it with answer_permission if it clearly belongs to the task the person gave; otherwise leave it to the person and say so.',
    ]
      .filter(Boolean)
      .join('\n');
    this.tellLead({ id: p.agentId, name: p.agentName }, text, lead.id);
  }

  /**
   * A worker on a task asks the person questions: the majordomo hears them as
   * they're asked, so it can pass on an answer the person already gave it.
   */
  private questionAsked(p: OpenPermission, questions: Question[]): void {
    const d = this.runningDelegation(p.agentId);
    const lead = d && this.deps.agents.get(d.leadAgentId);
    if (!d || !lead) return;
    const asked = questions.map((q, i) => {
      const options = q.options
        .map((o) => `"${o.label}"${o.description ? ` (${o.description})` : ''}`)
        .join(', ');
      return `${i + 1}. ${q.question}${options ? `\n   Options${q.multiSelect ? ' (any that apply)' : ''}: ${options}` : ''}`;
    });
    const text = [
      `${p.agentName} asks the person ${questions.length > 1 ? 'these questions' : 'a question'} in delegation ${d.id} (request id ${p.requestId}):`,
      ...asked,
      "If the person already answered it in what they told you (in the message that led to the task or since), pass their answer on with pass_on_answer, quoting their words. Otherwise tell them it's waiting on their answer (they can answer in the app); don't answer it yourself.",
    ].join('\n');
    this.tellLead({ id: p.agentId, name: p.agentName }, text, lead.id);
  }

  /** A worker's turn ended: close its delegation and tell the majordomo. */
  private turnEnded(agentId: string, result: TurnResult): void {
    const { agents, repos } = this.deps;
    const worker = agents.get(agentId);
    if (!worker || worker.role === 'lead') return;
    const d = repos.delegations.list({ workerAgentId: agentId, status: 'running' })[0];
    if (!d) {
      if (this.holding.get(agentId)?.reported) this.reportedTurnEnded(worker, result);
      else this.followedUp(worker, result);
      return;
    }
    // Work that ended as the turn did: the engine starts a turn about it.
    if (result === 'success' && agents.endedBackground(agentId).length) return this.hold(d, worker);
    // Work it left running: a server among it is looked for first, so a turn that left
    // only servers running closes now, not once a later check finds them.
    if (result === 'success' && agents.awaitedBackground(agentId).length) {
      void agents.checkServing(agentId).finally(() => this.afterServerCheck(d.id, agentId));
      return;
    }
    this.close(d, STATUS_OF[result]);
  }

  /** turnEnded, once the work it left running has been checked for servers. */
  private afterServerCheck(delegationId: string, agentId: string): void {
    const { agents, repos } = this.deps;
    const d = repos.delegations.get(delegationId);
    const worker = agents.get(agentId);
    // Meanwhile closed, held, or taken up by a new turn, which says what happens next when it ends.
    if (!d || d.status !== 'running' || !worker || this.holding.has(agentId) || agents.isBusy(agentId))
      return;
    if (agents.awaitedBackground(agentId).length || agents.endedBackground(agentId).length)
      this.hold(d, worker);
    else this.close(d, STATUS_OF.success);
  }

  private close(d: Delegation, status: EndedStatus, after = ''): void {
    const held = this.holding.get(d.workerAgentId);
    if (!(held?.reported && held.delegationId === d.id)) this.letGo(d.workerAgentId);
    const reply = this.newReply(d.workerAgentId);
    const limit = status === 'paused' ? this.afterLimit(d.workerAgentId) : null;
    const resumeAt = limit?.at ?? null;
    this.deps.repos.delegations.finish(
      d.id,
      status,
      reply || after ? `${reply ?? ''}${after}` : null,
      resumeAt,
    );
    this.endedTask(d.workerAgentId, status);
    // Stopped again on a retry after carrying on before: the majordomo heard of the first pause.
    const tries = limit?.retry ? (this.carriedOn.get(d.id) ?? 0) : 0;
    if (!tries) this.carriedOn.delete(d.id);
    this.report(d.id, { quiet: tries > 1 });
    this.deps.closed?.(d.workerAgentId);
    if (resumeAt !== null) this.scheduleResume();
  }

  /**
   * When an agent stopped by its engine's usage limit can carry on: once every
   * limit used up has reset, else when its error says, else try again in a while.
   */
  private afterLimit(agentId: string): { at: number; retry: boolean } {
    const { agents } = this.deps;
    const now = Date.now();
    const engine = agents.get(agentId)?.engine;
    const usedUp = engine ? this.usedUpUntil(engine, now) : undefined;
    if (usedUp) return { at: usedUp, retry: false };
    const said = resetsIn(agents.turnError(agentId) ?? '');
    return said ? { at: now + said, retry: false } : { at: now + RESUME_RETRY_MS, retry: true };
  }

  /** The engine's limits that haven't reset yet. */
  private liveLimits(engine: EngineId, now: number): UsageLimit[] {
    return (this.deps.limits?.(engine) ?? []).filter((l) => l.resetsAt && l.resetsAt > now);
  }

  /** When the last of the engine's used-up limits resets (the weekly one may outlast the 5-hour), if any is. */
  private usedUpUntil(engine: EngineId, now: number): number | undefined {
    const out = this.liveLimits(engine, now).filter((l) => l.leftPercent === 0);
    return out.length ? Math.max(...out.map((l) => l.resetsAt as number)) : undefined;
  }

  /** The agent's paused task, if it has one. */
  private pausedTaskOf(agentId: string): Delegation | undefined {
    return this.deps.repos.delegations.list({ workerAgentId: agentId, status: 'paused' })[0];
  }

  private requirePausedTaskOf(worker: Agent): Delegation {
    const d = this.pausedTaskOf(worker.id);
    if (!d) throw new Error(`${worker.name} has no paused task.`);
    return d;
  }

  /**
   * Waits for the next paused task that isn't due yet; run again whenever one
   * is paused or carries on. One that's due but can't carry on yet (its agent
   * busy, its engine full) waits for resumePaused, not the timer.
   */
  private scheduleResume(): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
    if (this.stopped) return;
    const now = Date.now();
    const next = this.deps.repos.delegations
      .paused()
      .flatMap((d) => (d.resumeAt !== null && d.resumeAt > now ? [d.resumeAt] : []))
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (next === Infinity) return;
    this.resumeTimer = setTimeout(
      () => {
        this.resumeTimer = undefined;
        this.resumeDue();
      },
      Math.min(next - now, MAX_TIMER_MS),
    );
  }

  /**
   * At startup, once the engines' sign-ins and limits are known: tasks paused
   * before the quit carry on now, or when they're due. Before then a send
   * would fail (no sign-in checked) and a used-up limit couldn't be seen.
   */
  start(): void {
    this.started = true;
    this.resumeDue();
  }

  /**
   * Paused tasks due now carry on, if they can: run whenever what kept one
   * waiting may have changed (a turn ended, a terminal closed, an agent was
   * archived, the engine's sign-in or limits were reported).
   */
  resumePaused(): void {
    this.resumeDue();
  }

  /** At quit: nothing carries on until the next start. */
  stop(): void {
    this.stopped = true;
    // What it was reading is in its session, and Needs-you opens what that asks as it closes.
    this.toldAll();
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
  }

  /**
   * Paused tasks whose time has come carry on, the longest paused first: each
   * with the same agent (so its session, worktree and branch), within its
   * engine's cap. One that can't yet (see whyNotResume) waits for the next
   * resumePaused. A paused task's issue never stopped counting in its room, so
   * carrying on can't go over the room's limit. The majordomo hears once per
   * batch. A paused task whose agent was archived won't carry on: it ends.
   */
  private resumeDue(): void {
    const { agents, repos } = this.deps;
    if (!this.started || this.stopped || this.resuming || agents.isClosing()) return;
    this.resuming = true;
    try {
      const now = Date.now();
      const resumed: Delegation[] = [];
      let changedAny = false;
      for (const d of repos.delegations.paused()) {
        const worker = agents.get(d.workerAgentId);
        if (!worker) {
          repos.delegations.endPaused(d.id, 'cancelled');
          this.carriedOn.delete(d.id);
          // A plan group may have been waiting on it: it reports as usual.
          this.report(d.id, { quiet: !d.planGroup });
          if (!d.planGroup) {
            this.tellAbout(
              null,
              `${repos.agents.get(d.workerAgentId)?.name ?? 'An agent'}'s paused ${NOUN[d.phase]} (delegation ${d.id})${d.issue ? ` on ${d.issue.id}` : ''} won't carry on: the agent was archived. Tell the person if the work still needs doing.`,
            );
          }
          changedAny = true;
          continue;
        }
        if (d.resumeAt === null || d.resumeAt > now) continue;
        // The status bar says a limit is still used up: wait for it rather than stop again at once.
        const usedUp = this.usedUpUntil(worker.engine, now);
        if (usedUp) {
          repos.delegations.postpone(d.id, usedUp);
          continue;
        }
        // One task per agent at a time: its send makes it busy only once it starts.
        if (resumed.some((r) => r.workerAgentId === worker.id) || this.whyNotResume(worker)) continue;
        if (this.carryOn(d, worker)) resumed.push(d);
      }
      // Once for the batch: what it runs (queued work starting, say) comes after every paused task.
      if (resumed.length || changedAny) this.changed();
      const first = resumed.filter((d) => this.carriedOn.get(d.id) === 1);
      if (first.length) this.toldResumed(first, 'Paused work carries on now that the usage limit has reset');
    } finally {
      this.resuming = false;
    }
    this.scheduleResume();
  }

  /** What keeps the agent from carrying on its paused task now, if anything: its paused task itself doesn't. */
  private whyNotResume(worker: Agent): string | null {
    const { agents, repos } = this.deps;
    if (agents.isBusy(worker.id)) return "it's working";
    if (this.occupied(worker.id)) return "it's waiting on its background work";
    if (this.claimed.has(worker.id)) return "it's being handed a task";
    if (agents.isInTerminal(worker.id)) return "it's open in the terminal";
    if (agents.isResetting(worker.id)) return "it's starting a fresh session";
    const engine = agents.engines().find((e) => e.id === worker.engine);
    if (!engine?.ready)
      return `${engine?.name ?? worker.engine} isn't signed in (${engine?.detail ?? 'unknown'})`;
    // A hand-out under way counts toward the cap only once its delegation is stored: wait for it.
    const handingOut =
      this.making.size > 0 ||
      [...this.claimed].some(
        (id) => !repos.delegations.list({ workerAgentId: id, status: 'running' }).length,
      );
    if (handingOut) return 'a task is being handed out';
    const cap = agents.cap(worker.engine);
    if (this.tasksOut(worker.engine) >= cap)
      return `${this.engineName(worker.engine)}'s ${cap} tasks out are taken`;
    return null;
  }

  /** Its paused task runs again, and the agent is told to carry on. Returns whether it did; the caller calls changed(). */
  private carryOn(d: Delegation, worker: Agent): boolean {
    const { agents, repos } = this.deps;
    if (!repos.delegations.resume(d.id)) return false;
    this.carriedOn.set(d.id, (this.carriedOn.get(d.id) ?? 0) + 1);
    // What it says from here is the task's again.
    this.ended.delete(worker.id);
    const branch =
      d.issue?.branch && worker.branch === d.issue.branch
        ? ` You're still on the branch "${worker.branch}".`
        : '';
    // The issue may have changed while it was paused: it goes with Linear's latest.
    this.issueNow(d.issue)
      .then((issueNote) => {
        // Stopped while Linear was asked: it doesn't carry on after all.
        if (repos.delegations.get(d.id)?.status !== 'running') return;
        return agents.send(
          worker.id,
          // The task again: its session may not have it (a fresh one after a reset, say).
          `${CARRY_ON}${branch}\n\nThe task, in case you need it again:\n\n${d.task}${issueNote}\n\n${NOTE[d.phase]}`,
          { from: MAJORDOMO_NAME },
        );
      })
      .catch((err: Error) => {
        // As a hand-out whose send fails (dispatch): it ends, and the majordomo hears why.
        repos.delegations.finish(d.id, 'failed', err.message);
        this.carriedOn.delete(d.id);
        this.endedTask(worker.id, 'failed');
        this.report(d.id);
        this.changed();
      });
    return true;
  }

  /** The issue as Linear has it now, to go with a task's message; '' when there's none or Linear can't say. */
  private async issueNow(issue: { id: string } | null | undefined): Promise<string> {
    if (!issue || !this.deps.issueBrief) return '';
    const brief = await this.deps.issueBrief(issue.id).catch(() => null);
    return brief ? `\n\n${ISSUE_NOW}\n\n${brief}` : '';
  }

  /** One message for the tasks that carried on together; `why` starts it. */
  private toldResumed(resumed: Delegation[], why: string): void {
    const { agents } = this.deps;
    const lines = resumed.map((d) => {
      const name = agents.get(d.workerAgentId)?.name ?? 'An agent';
      return `- ${name}: its ${NOUN[d.phase]} (delegation ${d.id})${d.issue ? ` on ${d.issue.id}` : ''}: ${gist(d.task)}`;
    });
    this.tellAbout(
      null,
      `${why}, each with the same agent on the same branch, from where it stopped:\n${lines.join('\n')}\nYou'll get a message when each is done, as usual. Nothing to tell the person unless they asked.`,
    );
  }

  /**
   * Keeps the task open while its agent's background work runs, up to its
   * first check (see longRunning); past that, held on until it finishes.
   */
  private hold(d: Delegation, worker: Agent): void {
    const { agents } = this.deps;
    const tasks = agents.awaitedBackground(worker.id);
    const held = this.holding.get(worker.id);
    if (held) {
      for (const t of tasks) held.awaited.add(t.id);
    } else {
      this.holding.set(worker.id, {
        delegationId: d.id,
        awaited: new Set(tasks.map((t) => t.id)),
        nudged: false,
      });
      const lead = agents.get(d.leadAgentId);
      if (lead && tasks.length) {
        agents.note(
          lead.id,
          `${worker.name} is waiting on work it runs in the background: ${tasks.map((t) => t.description).join('; ')}. Its task stays open until that ends, or is reported if it's still running at the next check (every ${Math.round(this.checkEveryMs() / 60_000)} minutes from when the work started).`,
          worker.id,
        );
      }
    }
    this.backgroundChanged(worker.id);
  }

  /** Waiting on background work, or its task still open while it picks up again. */
  private occupied(agentId: string): boolean {
    return this.deps.agents.isWaiting(agentId) || this.holding.has(agentId);
  }

  private letGo(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held) return;
    if (held.wake) clearTimeout(held.wake);
    this.holding.delete(agentId);
  }

  /**
   * Its background work changed. Once none is left and no turn is under way,
   * the agent gets a few seconds to pick up on its own (Claude starts a turn
   * about finished work by itself) before wakeUp steps in.
   */
  private backgroundChanged(agentId: string): void {
    const held = this.holding.get(agentId);
    const { agents } = this.deps;
    if (!held) {
      this.settleOwing(agentId);
      // Found to be servers only: it's free with no turn ending to say so, for a queue or to
      // retire a helper. Work that ended isn't that: it may start a turn about it.
      if (
        !agents.isBusy(agentId) &&
        !agents.awaitedBackground(agentId).length &&
        !agents.endedBackground(agentId).length
      )
        this.changed();
      return;
    }
    // Found to be servers: they won't end as work does, so nothing's owed about them, even once they stop.
    for (const id of held.awaited) if (agents.isServer(agentId, id)) held.awaited.delete(id);
    if (agents.isBusy(agentId) || agents.awaitedBackground(agentId).length) {
      if (held.wake) clearTimeout(held.wake);
      held.wake = undefined;
      return;
    }
    if (held.wake) return;
    held.wake = setTimeout(() => this.wakeUp(agentId), this.deps.wakeMs ?? BACKGROUND_WAKE_MS);
    held.wake.unref?.();
  }

  /**
   * Its background work ended and it didn't pick up. If it was waiting on that
   * work, it's told once; otherwise (or if it already was) its last reply stands.
   */
  private wakeUp(agentId: string): void {
    const held = this.holding.get(agentId);
    if (!held) return;
    held.wake = undefined;
    const { agents, repos } = this.deps;
    // Closing: the next start ends every open task.
    if (agents.isClosing()) return;
    // A turn of its own (whose end decides) or new background work.
    if (agents.isBusy(agentId) || agents.awaitedBackground(agentId).length) return;
    const d = repos.delegations.get(held.delegationId);
    // Ended meanwhile (cancelled, say), or reported and then stopped: nothing more to say.
    if (!d || (d.status !== 'running' && (!held.reported || held.stopped))) {
      this.letGo(agentId);
      if (d) this.needntSay(agentId);
      this.changed();
      return;
    }
    // Archived meanwhile: nothing more will come.
    if (!agents.get(agentId)) {
      if (d.status === 'running') this.close(d, 'cancelled');
      else this.letGo(agentId);
      this.changed();
      return;
    }
    // Servers aren't in it (see backgroundChanged): what's left is work that ended.
    if (held.awaited.size && !held.nudged) {
      held.nudged = true;
      const summaries = agents.endedBackground(agentId);
      agents
        .send(
          agentId,
          `The work you ran in the background has ended${summaries.length ? `: ${summaries.join('; ')}` : ''}. Carry on with your task, or if it's done, reply with your result.`,
          { from: APP_SENDER },
        )
        // It can't be told: what it said last is all there is.
        .catch(() => this.done(d));
      return;
    }
    this.done(d);
  }

  /** An agent that owes the majordomo what it said (see owing): once its background work ended and it starts no turn. */
  private settleOwing(agentId: string): void {
    if (!this.owing.has(agentId)) return;
    const { agents } = this.deps;
    clearTimeout(this.owing.get(agentId));
    this.owing.set(agentId, undefined);
    if (agents.isBusy(agentId) || agents.awaitedBackground(agentId).length) return;
    const wake = setTimeout(() => {
      // A turn it's on says it as it ends.
      if (agents.isClosing() || agents.isBusy(agentId) || agents.awaitedBackground(agentId).length) return;
      this.oweNothing(agentId);
      const worker = agents.get(agentId);
      if (worker) this.followedUp(worker, 'success');
    }, this.deps.wakeMs ?? BACKGROUND_WAKE_MS);
    wake.unref?.();
    this.owing.set(agentId, wake);
  }

  /**
   * Before its next task: the majordomo hears what it was still to hear of the
   * last. What it said while its background work ran, or what the person wrote
   * that nothing passed on yet (in a turn that was stopped, mostly).
   */
  private passOwed(worker: Agent): void {
    const owed = this.owing.has(worker.id);
    this.oweNothing(worker.id);
    if (owed) this.saidMore(worker, 'success');
    else if (this.personsWords(worker.id)) {
      const { messages } = this.deps.repos;
      const end = messages.lastTurnEnd(worker.id);
      // A turn that a crash cut off has no end of its own. Whoever's message started
      // it: the person may only have answered what it asked mid-turn.
      const ended = end && end.seq > (messages.latest(worker.id, 'sent')?.seq ?? 0);
      this.exchanged(worker, ended ? end.result : 'interrupted');
    }
  }

  /** On start: what an agent said that was still to be passed on when the app closed or crashed (see owing). */
  private passOwedBefore(worker: Agent): void {
    const { agents, delegations, messages } = this.deps.repos;
    const d = delegations.list({ workerAgentId: worker.id })[0];
    if (!d || d.status === 'running' || d.status === 'paused') return;
    const end = messages.lastTurnEnd(worker.id);
    const reply = messages.latest(worker.id, 'reply');
    const passed = agents.passedOn(worker.id);
    if (end?.result !== 'success' || !reply || reply.seq > end.seq) return;
    if (reply.seq <= messages.seq(passed.said)) return;
    this.ended.set(worker.id, { personSaid: messages.seq(passed.wrote), status: d.status });
    this.followedUp(worker, 'success');
  }

  private oweNothing(agentId: string): void {
    clearTimeout(this.owing.get(agentId));
    this.owing.delete(agentId);
  }

  /** Its agent is done with it: the task closes now, or if it was reported at a check, the majordomo hears it finished. */
  private done(d: Delegation): void {
    if (d.status === 'running') this.close(d, 'done');
    else this.finished(d.workerAgentId);
  }

  /** A turn of an agent whose task was reported at a check while it still worked. */
  private reportedTurnEnded(worker: Agent, result: TurnResult): void {
    const held = this.holding.get(worker.id);
    if (!held) return;
    const taken = result === 'success' && !this.endedFor(worker.id);
    if (taken || (turnFailed(result) && !held.stopped)) {
      this.letGo(worker.id);
      // As after any task that ended: the turn was the person's, or failed.
      this.followedUp(worker, result);
      return;
    }
    // Stopped: held on, silent, until it settles (a turn it starts about the stop is part of it).
    if (result !== 'success') held.stopped = true;
    // Work still running, or just ended (the engine starts a turn about it): what it says after.
    const { agents } = this.deps;
    if (
      held.stopped ||
      agents.awaitedBackground(worker.id).length ||
      agents.endedBackground(worker.id).length
    ) {
      this.backgroundChanged(worker.id);
      return;
    }
    this.finished(worker.id);
  }

  /**
   * A task reported at a check while its agent still worked, now done (no turn
   * under way, no background work left): the majordomo hears its final answer,
   * once.
   */
  private finished(agentId: string): void {
    const held = this.holding.get(agentId);
    this.letGo(agentId);
    const { agents, repos } = this.deps;
    const worker = agents.get(agentId);
    const d = held && repos.delegations.get(held.delegationId);
    const lead = d && agents.get(d.leadAgentId);
    if (!worker || !d || !lead) {
      this.changed();
      return;
    }
    const reply = this.newReply(agentId);
    // For collect: the answer the report had is out of date.
    if (reply) repos.delegations.setResult(d.id, reply);
    const what = `the ${NOUN[d.phase]}${d.issue ? ` on ${d.issue.id} "${d.issue.title}"` : ''} (delegation ${d.id})`;
    const asks = this.asksOf(d, reply);
    const theirs = this.meanwhile(worker);
    this.caughtUp(agentId);
    this.pass({
      kind: 'finished',
      text: [
        `${worker.name} finished ${what}, reported earlier while its background work still ran.`,
        reply ? reported(reply, TASK_REPORT_MAX) : '(It said nothing after that report.)',
        ...(worker.branch ? [`Branch: ${worker.branch}`] : []),
        ...theirs,
        ...(asks ? [asks.text] : []),
      ].join('\n\n'),
      from: worker.name,
      workerIds: [worker.id],
      delegationIds: [d.id],
      asks,
      failed: `${worker.name} finished ${what}, but the majordomo couldn't be told`,
    });
  }

  /** Background work past a check, for the Running panel. */
  longRunningWork(): LongRunningWork[] {
    return this.watch.list();
  }

  private checkEveryMs(): number {
    return this.deps.checkEveryMs ?? CHECK_EVERY_MS;
  }

  /**
   * A worker's background work is still running at a check. A task still open
   * on it is reported now, with what's running, and what follows is passed on
   * later; otherwise the majordomo hears how long it has run. Nothing is stopped.
   */
  private longRunning(work: LongRunningWork): void {
    const { agents, repos } = this.deps;
    const worker = agents.get(work.agentId);
    if (!worker) return;
    const minutes = Math.round(work.runningMs / 60_000);
    const what = work.tasks.join('; ');
    const held = this.holding.get(work.agentId);
    const d = held && !held.reported ? repos.delegations.get(held.delegationId) : undefined;
    if (held && d?.status === 'running') {
      // Kept on (see close), to tell the majordomo once it finishes.
      held.reported = true;
      this.close(
        d,
        'done',
        `\n\n(Reported after ${minutes} minutes of work in the background, still running: ${what}. It isn't stopped by itself, and its time counts toward the issue until it ends; stop_background stops it. Once it finishes, you'll hear its final answer, unless it's stopped.)`,
      );
      return;
    }
    if (held && !held.reported) this.letGo(work.agentId);
    const lead = agents.lead();
    if (!lead) return;
    const issue = repos.delegations.list({ workerAgentId: worker.id })[0]?.issue;
    agents
      .send(
        lead.id,
        `${worker.name}${issue ? ` (on ${issue.id} "${issue.title}")` : ''} has had work running in the background for ${minutes} minutes: ${what}. It isn't stopped by itself, and its time counts toward the issue until it ends. Check whether it's still doing something useful; if it's stuck, stop it with stop_background.`,
        { from: APP_SENDER, fromAgentIds: [worker.id] },
      )
      .catch(() => undefined);
  }

  /**
   * Whether how the agent's turn under way ends (or an error now) is the
   * majordomo's to tell the person: it's on a task handed out, or still on one
   * that ended (see ended). Needs-you leaves those to it. Of a turn that's the
   * person's, they get their own card, even if the majordomo hears it too (exchanged).
   */
  hears(agentId: string): boolean {
    return (
      this.deps.repos.delegations.list({ workerAgentId: agentId, status: 'running' }).length > 0 ||
      this.endedFor(agentId) !== undefined
    );
  }

  private endedTask(agentId: string, status: EndedStatus): void {
    this.ended.set(agentId, { personSaid: this.deps.agents.lastFromPersonSeq(agentId), status });
  }

  /**
   * Its ended task, unless the person has written to it since: what follows is theirs.
   * By message order, not time: one stored before the task ended came first, even in the
   * same millisecond. And one that wasn't sent after all (it became a note) leaves the task's.
   */
  private endedFor(agentId: string) {
    const e = this.ended.get(agentId);
    if (!e) return undefined;
    return this.deps.agents.lastFromPersonSeq(agentId) > e.personSaid ? undefined : e;
  }

  /** How its task ended, for a message about what came after. */
  private endedAs(status: EndedStatus): string {
    return ENDED_AS[status];
  }

  /**
   * A turn of an agent with no task open ended: the majordomo hears how it
   * went, as its task's (see ended) or the person's.
   */
  private followedUp(worker: Agent, result: TurnResult): void {
    const { agents } = this.deps;
    this.oweNothing(worker.id);
    // Background work still running: what it says once that ends.
    if (result === 'success' && agents.awaitedBackground(worker.id).length) {
      this.owing.set(worker.id, undefined);
      return;
    }
    this.saidMore(worker, result);
  }

  /** followedUp, with nothing left to wait for. */
  private saidMore(worker: Agent, result: TurnResult): void {
    const { agents, repos } = this.deps;
    const e = this.endedFor(worker.id);
    if (!e) this.ended.delete(worker.id);
    // Interrupted: nothing to pass on yet. What the person wrote goes with what's next (passOwed, say).
    if (result === 'interrupted') return;
    if (!e) return this.exchanged(worker, result);
    const reply = this.newReply(worker.id);
    // Not a new turn, always: a cancel's interrupt can come too late, and this is the turn it cancelled.
    const text =
      result === 'success'
        ? `${worker.name} said more after its task ${this.endedAs(e.status)}:

${reported(reply ?? '(No reply.)', PLAN_REPORT_MAX, '; collect has only what it said before')}`
        : `${worker.name} ${result === 'limited' ? 'hit the usage limit' : 'hit an error'} after its task ${this.endedAs(e.status)}: ${agents.turnError(worker.id) ?? 'The turn ended with an error.'}`;
    const d = repos.delegations.list({ workerAgentId: worker.id })[0];
    const asks = d && result === 'success' ? this.asksOf(d, reply) : undefined;
    const theirs = this.meanwhile(worker);
    this.caughtUp(worker.id);
    this.pass({
      kind: 'more',
      text: [text, ...theirs, ...(asks ? [asks.text] : [])].join('\n\n'),
      from: worker.name,
      workerIds: [worker.id],
      delegationIds: d ? [d.id] : [],
      asks,
    });
  }

  /**
   * A turn of an agent that's the person's: they wrote to it since its task
   * ended (or the app restarted since). While an issue or plan it was handed is
   * in flight, the majordomo hears it too, so it keeps up with what they settle
   * between them: their words and the reply, in one message. They've seen it,
   * so a reply of the majordomo's that only takes note of it raises no card.
   */
  private exchanged(worker: Agent, result: TurnResult): void {
    const { agents, repos } = this.deps;
    const on = this.latestInFlight(worker.id);
    if (!on) return;
    const theirs = this.personsWords(worker.id);
    const reply = this.newReply(worker.id);
    const replied =
      result === 'success'
        ? `${worker.name} replied:\n\n${reported(reply ?? '(No reply.)', TASK_REPORT_MAX)}`
        : result === 'interrupted'
          ? `${worker.name} was stopped before it finished answering${reply ? `, having said:\n\n${reported(reply, TASK_REPORT_MAX)}` : '.'}`
          : `${worker.name} ${result === 'limited' ? 'hit the usage limit' : 'hit an error'}: ${agents.turnError(worker.id) ?? 'The turn ended with an error.'}`;
    const questions = new Map(
      this.decisionsOn(worker.id).flatMap((id) => {
        const i = repos.needsYou.get(id);
        return i?.kind === 'decision' ? [[id, i.question] as const] : [];
      }),
    );
    // What it asked that the majordomo hasn't asked them yet, and they may have answered here.
    for (const { asks, workerIds } of repos.leadNews.list())
      if (asks && workerIds[0] === worker.id && !repos.needsYou.get(asks.id)?.resolvedAt)
        questions.set(asks.id, asks.decision.question);
    const open = [...questions].map(([id, question]) => `decision ${id} ("${clip(question, 120)}")`);
    const name = on.issue ? `${on.issue.id} "${on.issue.title}"` : 'its plan';
    const text = [
      theirs
        ? `The person wrote to ${worker.name} directly, in its own chat (it's on ${name}).`
        : `${worker.name} said more in its chat with the person (it's on ${name}).`,
      ...(theirs ? [theirs] : []),
      replied,
      `They have this in ${worker.name}'s chat and Needs-you, so don't tell them again. ${
        open.length
          ? `If their words to it settle ${open.join(' or ')}, close it with decided, quoting them; if this changes what it asks, ask it again (tell_papa, its id as updates).`
          : 'None of your open decisions is on it.'
      } If that leaves nothing for you to do, end your reply in a few words.`,
    ].join('\n\n');
    this.caughtUp(worker.id);
    this.pass({
      kind: 'exchange',
      text,
      from: worker.name,
      workerIds: [worker.id],
      delegationIds: [on.id],
    });
  }

  /**
   * What the person told the agent that the majordomo hasn't heard yet: their
   * messages, and their answers to what it asked mid-turn.
   */
  private personsWords(workerId: string): string | undefined {
    const { links, messages, needsYou } = this.deps.repos;
    const passed = this.deps.repos.agents.passedOn(workerId);
    const wrote = messages.fromPersonAfter(workerId, messages.seq(passed.wrote)).map(({ id, text }) => {
      // What it had asked mid-turn and this cleared, from the card or by writing in its chat.
      const asked = links.cleared(id).flatMap((card) => {
        const item = needsYou.get(card);
        return (item?.kind === 'permission' && item.questions) || [];
      });
      const how = asked.length
        ? `After it asked ${asked.map((q) => `"${q.question}"`).join(', ')}, they wrote`
        : 'They wrote';
      return `${how}:\n\n${reported(text, TASK_REPORT_MAX)}`;
    });
    const all = [...passed.answered, ...wrote];
    return all.length ? all.join('\n\n') : undefined;
  }

  /** The person's words to the agent (personsWords), for a message about its task; empty for none. */
  private meanwhile(worker: Pick<Agent, 'id' | 'name'>): string[] {
    const theirs = this.personsWords(worker.id);
    return theirs
      ? [`Meanwhile, the person spoke to ${worker.name} directly, in its own chat.\n\n${theirs}`]
      : [];
  }

  /** The agent's last reply, unless the majordomo has had it: a turn that says nothing doesn't say it again. */
  private newReply(workerId: string): string | undefined {
    const { agents, repos } = this.deps;
    const m = agents.lastReplyMessage(workerId);
    const passed = repos.agents.passedOn(workerId);
    if (m?.body.type !== 'assistant') return undefined;
    return repos.messages.seq(m.id) <= repos.messages.seq(passed.said) ? undefined : m.body.text;
  }

  /** The majordomo is told all that was said in the agent's chat so far (or needn't be: it came before its task). */
  private caughtUp(workerId: string): void {
    const { agents, messages } = this.deps.repos;
    agents.setPassedOn(workerId, {
      wrote: messages.latest(workerId, 'fromPerson')?.id ?? null,
      said: messages.latest(workerId, 'reply')?.id ?? null,
      answered: [],
    });
  }

  /** What the agent said is none the majordomo needs (it stopped that work itself, say), also after a restart. */
  private needntSay(workerId: string): void {
    const { agents, messages } = this.deps.repos;
    agents.setPassedOn(workerId, {
      ...agents.passedOn(workerId),
      said: messages.latest(workerId, 'reply')?.id ?? null,
    });
  }

  /** The person answered a worker's questions while it waited on them, so no message of theirs in its chat says what. */
  personAnswered(agentId: string, questions: Question[], answers: string[]): void {
    const { agents } = this.deps.repos;
    if (agents.get(agentId)?.role === 'lead') return;
    const said = questions.map((q, i) => `Asked "${q.question}", they answered: ${answers[i]?.trim() ?? ''}`);
    const passed = agents.passedOn(agentId);
    agents.setPassedOn(agentId, { ...passed, answered: [...passed.answered, ...said] });
  }

  /**
   * What an agent's reply on a task leaves to the person (its "Needs an answer"
   * line), as a decision of the majordomo's: `text` tells it so, and the
   * decision is raised once that reaches it (sendNews), so it's asked when its
   * reply ends even if that doesn't. Asked again, not twice, if the person has
   * answered it before (or it's the same question still open), so it joins that
   * exchange. Not for plans, which have a decision of their own.
   */
  private asksOf(
    d: Delegation & { goalId: string },
    reply: string | null | undefined,
  ): { text: string; id: string; decision: Decision } | undefined {
    const { agents, decisions, repos, rooms } = this.deps;
    const question = d.phase === 'plan' || !reply ? undefined : needsAnswer(reply);
    if (!question || !decisions) return undefined;
    const roomId = agents.get(d.workerAgentId)?.roomId;
    const room = roomId ? rooms.get(roomId) : undefined;
    const f =
      d.issue &&
      repos.delegations.issuesInFlight(roomId ?? undefined).find((x) => x.issue?.id === d.issue?.id);
    const about: Decision = {
      room: room ? tagOf(room) : null,
      question,
      // An issue no longer in flight would close it at once.
      ...(d.issue && f ? { issue: d.issue, handOut: f.delegationId } : {}),
    };
    const key = this.keyOf(about);
    const replied = repos.links.answeredAt();
    const from = repos.links.repliesTo(d.goalId);
    const same = decisions.open().filter((i) => {
      if (i.plan || i.queuedId || i.room?.id !== about.room?.id || this.keyOf(i) !== key) return false;
      return i.question === question || (replied.has(i.id) && (key !== undefined || from.includes(i.id)));
    });
    // Several could be the one: a card too many is better than one that loses its question.
    const id =
      (same.find((i) => i.question === question) ?? (same.length === 1 ? same[0] : undefined))?.id ??
      randomUUID();
    return {
      text: `It needs an answer from the person: "${question}". The app asks them, as decision ${id}, so give that no decision of its own: tell them about this with tell_papa giving its id as updates. If they answered it already in what they told you, send the agent their answer instead, and it isn't asked.`,
      id,
      decision: about,
    };
  }

  /**
   * Tells the majordomo what the app did about an agent's work (a process it
   * stopped, say), as from that agent; null: from the app.
   */
  tellAbout(agentId: string | null, text: string): void {
    const agent = agentId ? this.deps.repos.agents.get(agentId) : undefined;
    if (agent?.role === 'lead') return;
    if (agent) return this.tellLead(agent, text);
    const lead = this.deps.agents.lead();
    if (lead) this.deps.agents.send(lead.id, text, { from: APP_SENDER }).catch(() => undefined);
  }

  /** Tells the majordomo something about a worker, as from that worker. */
  private tellLead(
    worker: Pick<Agent, 'id' | 'name'>,
    text: string,
    leadId = this.deps.agents.lead()?.id,
  ): void {
    if (!leadId) return;
    this.deps.agents
      .send(leadId, text, { from: worker.name, fromAgentIds: [worker.id] })
      .catch(() => undefined);
  }

  /**
   * Its session failed outside a turn. On a task that ended, the majordomo
   * hears; one still open ends as it would have (its turn's end, or its
   * background work's).
   */
  private sessionFailed(agentId: string, message: string): void {
    const worker = this.deps.agents.get(agentId);
    // On a task still open, endedFor has nothing: a hand-out clears it before its delegation exists.
    const e = this.endedFor(agentId);
    if (!worker || worker.role === 'lead' || !e) return;
    // Reported at a check and still being finished: this is how it ends.
    if (this.holding.get(agentId)?.reported) {
      this.letGo(agentId);
      this.changed();
    }
    this.tellLead(
      worker,
      `${worker.name}'s session failed after its task ${this.endedAs(e.status)}: ${message}`,
    );
  }

  /**
   * Tells the majordomo a delegation ended: its answer, or for a plan group,
   * every plan once the last is in. `quiet` (a task the majordomo cancelled
   * itself) sends nothing.
   */
  private report(delegationId: string, opts: { quiet?: boolean } = {}): void {
    const { agents, repos } = this.deps;
    const d = repos.delegations.get(delegationId);
    if (!d) return;
    const lead = agents.get(d.leadAgentId);
    if (!lead) return;
    const worker = agents.get(d.workerAgentId);
    const from = worker?.name ?? 'An agent';
    const what = (s: Delegation['status']) => (s === 'running' ? REPORTED_AS.cancelled : REPORTED_AS[s]);

    let parts: string[] = [];
    let ended: Delegation[];
    // A group's report holds every plan, so it's from all of them, not just the last to finish.
    let sender = from;
    const asks = opts.quiet || d.status !== 'done' ? undefined : this.asksOf(d, d.resultText);
    if (d.planGroup) {
      if (this.openGroups.has(d.planGroup) || this.reportedGroups.has(d.planGroup)) return;
      ended = repos.delegations.group(d.planGroup);
      // A paused plan is still to come: it carries on when the limit resets.
      if (ended.some((g) => g.status === 'running' || g.status === 'paused')) {
        const how = d.status === 'done' ? 'is in' : `ended (${d.status})`;
        agents.note(lead.id, `${from}'s plan ${how}; waiting for the others.`, d.workerAgentId);
        return;
      }
      this.reportedGroups.add(d.planGroup);
      sender = senders(ended.flatMap((g) => agents.get(g.workerAgentId)?.name ?? []));
      parts = [
        `The plans are in for: ${gist(d.task)}`,
        ...ended.map((g) => {
          const who = agents.get(g.workerAgentId);
          const name = who ? `${this.engineName(who.engine)}: ${who.name}` : 'An archived agent';
          const body =
            g.status === 'done' ? (g.resultText ?? '(No reply.)') : `(It ${what(g.status)} the plan.)`;
          const theirs = who ? this.meanwhile(who) : [];
          return [`## ${name} (delegation ${g.id})`, reported(body, PLAN_REPORT_MAX), ...theirs].join('\n\n');
        }),
        `Compare them for the person now${this.tellIn(d.workerAgentId)}, as your instructions say, then wait for their decision.`,
      ];
    } else {
      ended = [d];
      const tellIn = this.tellIn(d.workerAgentId);
      if (!opts.quiet) {
        parts = [
          `${from} ${what(d.status)} the ${NOUN[d.phase]} (delegation ${d.id}).`,
          ...(d.status === 'paused' && d.resumeAt
            ? [
                `It carries on by itself at about ${localTime(d.resumeAt)}, when the limit should reset, with the same agent on the same branch, from where it stopped. Until then the agent is kept for it; ${FREE_PAUSED}.`,
              ]
            : []),
          d.resultText ? reported(d.resultText, TASK_REPORT_MAX) : '(No reply.)',
          ...(worker?.branch ? [`Branch: ${worker.branch}`] : []),
          ...this.meanwhile({ id: d.workerAgentId, name: from }),
          d.phase === 'plan' && d.status === 'done'
            ? `Show it to the person${tellIn}, then wait for their decision.`
            : `Tell the person about it${tellIn}, giving it a decision if it leaves one to them.`,
          ...(asks ? [asks.text] : []),
        ];
      }
    }

    const ids = ended.map((e) => e.id);
    if (!parts.length) {
      repos.delegations.markReported(ids, Date.now());
      this.needntSay(d.workerAgentId);
      return;
    }
    for (const e of ended) this.caughtUp(e.workerAgentId);
    this.pass({
      kind: 'report',
      text: parts.join('\n\n'),
      from: sender,
      workerIds: [...new Set(ended.map((e) => e.workerAgentId))],
      delegationIds: ids,
      asks,
      failed: d.planGroup
        ? `The plans from ${sender} are in, but the majordomo couldn't be told`
        : `${from} ${what(d.status)} its ${NOUN[d.phase]}, but the majordomo couldn't be told`,
    });
  }

  /**
   * Tells the majordomo, once the agent is caught up with (caughtUp): kept until
   * the turn in which it read it ends (toldAll), so it's told even if this fails.
   */
  private pass({
    asks,
    ...news
  }: Omit<LeadNews, 'asks'> & { asks?: ReturnType<LeadService['asksOf']> }): void {
    const { agents, leadNews } = this.deps.repos;
    const wrote = news.workerIds[0] ? agents.passedOn(news.workerIds[0]).wrote : null;
    leadNews.add({
      ...news,
      ...(asks ? { asks: { id: asks.id, decision: asks.decision, wrote } } : {}),
    });
    // After any that couldn't reach it before, so it hears things in the order they happened.
    this.resendNews();
  }

  private sendNews(news: StoredNews): void {
    const { agents, repos, time, decisions } = this.deps;
    const lead = agents.lead();
    if (!lead) return;
    const isReport = news.kind === 'report';
    const about = news.delegationIds.flatMap((id) => repos.delegations.get(id) ?? []);
    const telling: Telling = { newsId: news.id, ids: news.delegationIds, read: false };
    this.telling.add(telling);
    agents
      .send(lead.id, news.text, {
        from: news.from,
        // The chat adds each one's room from these, as it is when shown.
        fromAgentIds: news.workerIds,
        ...(news.kind === 'exchange' ? { quiet: true } : {}),
        // When it's delivered (not when it's queued): the person reads about these
        // issues next, and the majordomo's reply to it is about them.
        onDeliver: (m) => {
          telling.read = true;
          if (isReport || news.kind === 'finished')
            for (const d of about) if (d.issue) time?.waitsOnPerson(d.issue);
          // Reports queue, so the reply this starts is the one that shows the plans.
          const plan = isReport ? this.planDecision(about) : undefined;
          if (plan) decisions?.coming(lead.id, plan, { raisedBy: m.id });
          if (news.asks) this.raise(lead.id, news, m);
        },
      })
      .then(() => {
        if (isReport) repos.delegations.markReported(news.delegationIds, Date.now());
        if (!this.untold) return;
        this.untold = false;
        this.resendNews();
      })
      .catch((err: Error) => {
        this.telling.delete(telling);
        this.untold = true;
        this.changed();
        // Closing: it's sent again on the next start, so there's nothing to say now.
        if (agents.isClosing()) return;
        // The person hears of each once, those that waited behind this one too.
        for (const n of this.waitingNews()) {
          if (n.failed && !this.saidUntold.has(n.id))
            agents.note(lead.id, `${n.failed}: ${err.message}`, n.workerIds.at(-1));
          this.saidUntold.add(n.id);
        }
      });
  }

  /**
   * What the agent's reply asks is the majordomo's to ask once its reply ends.
   * Not if the majordomo gave the agent something to go on with in this reply,
   * from what the person said before. What they write to the agent themselves
   * meanwhile may answer it or not, so it's asked, as one they've replied to.
   */
  private raise(leadId: string, news: StoredNews, m: ChatMessage): void {
    const { decisions, repos } = this.deps;
    const [workerId] = news.workerIds;
    if (!workerId || !news.asks) return;
    const latest = () => repos.delegations.list({ workerAgentId: workerId })[0]?.id;
    const before = latest();
    decisions?.coming(leadId, news.asks.decision, {
      raisedBy: m.id,
      updates: news.asks.id,
      moot: () => latest() !== before,
      replies: () => this.repliesTo(news).map((r) => r.id),
    });
  }

  /** What the person wrote to the agent since it asked what the news leaves to them. */
  private repliesTo({ asks, workerIds: [workerId], createdAt }: StoredNews): ChatMessage[] {
    const { messages } = this.deps.repos;
    if (!asks || !workerId) return [];
    return messages
      .fromPersonAfter(workerId, messages.seq(asks.wrote))
      .flatMap(({ id }) => messages.get(id) ?? [])
      .filter((m) => writtenAt(m) >= createdAt);
  }

  /** repliesTo, for a decision the majordomo hasn't asked yet. */
  private wroteSince(decisionId: string): ChatMessage[] {
    return this.deps.repos.leadNews
      .list()
      .flatMap((n) => (n.asks?.id === decisionId ? this.repliesTo(n) : []));
  }

  /** The turn in which the majordomo read its news is over: it needn't be told that again. */
  private toldAll(): void {
    for (const t of this.telling) {
      if (!t.read) continue;
      this.telling.delete(t);
      this.deps.repos.leadNews.remove(t.newsId);
    }
  }

  /**
   * News that isn't on its way to the majordomo (sending it failed, or the app
   * closed first) or is new: sends it, oldest first. While sending fails, only
   * the oldest is tried, as each try shows in its chat; the rest follow once it goes.
   */
  private resendNews(): void {
    if (this.stopped || !this.deps.agents.lead()) return;
    if (this.untold && [...this.telling].some((t) => !t.read)) return;
    const waiting = this.waitingNews();
    for (const n of this.untold ? waiting.slice(0, 1) : waiting) this.sendNews(n);
  }

  /** News that isn't on its way to the majordomo, oldest first. */
  private waitingNews(): StoredNews[] {
    const onItsWay = new Set([...this.telling].map((t) => t.newsId));
    return this.deps.repos.leadNews.list().filter((n) => !onItsWay.has(n.id));
  }

  /**
   * The person's choice a plan report leaves them (a group's, or one plan's,
   * asked again, say): none if no plan came in.
   */
  private planDecision(ended: Delegation[]): Decision | undefined {
    const d = ended.find((e) => e.phase === 'plan' && e.status === 'done');
    const roomId = d && this.deps.agents.get(d.workerAgentId)?.roomId;
    const room = roomId ? this.deps.rooms.get(roomId) : undefined;
    if (!d || !room) return undefined;
    const f = this.deps.repos.delegations
      .issuesInFlight()
      .find((x) => x.roomId === room.id && inFlightKey(x) === inFlightKey(d));
    return {
      plan: true,
      room: tagOf(room),
      question: `Choose a plan for ${d.issue ? `${d.issue.id} "${clip(d.issue.title, 120)}"` : `"${clip(d.task, 120)}"`}`,
      ...(d.issue ? { issue: d.issue } : {}),
      ...(f ? { handOut: f.delegationId } : {}),
    };
  }

  /**
   * On start: what never reached the majordomo, or that it hadn't finished with
   * (the app closed or crashed, or sending failed), and plans cut off by the
   * close, which no report was made for yet, so the person can still choose.
   */
  resendLost(): void {
    const { agents, repos } = this.deps;
    if (!agents.lead()) return;
    const kept = new Set(repos.leadNews.list().flatMap((n) => (n.kind === 'report' ? n.delegationIds : [])));
    this.resendNews();
    const lost = repos.delegations
      .list()
      .filter(
        (d) => d.phase === 'plan' && d.status !== 'running' && d.reportedAt === null && !kept.has(d.id),
      );
    const seen = new Set<string>();
    for (const d of lost) {
      const key = d.planGroup ?? d.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const group = d.planGroup ? repos.delegations.group(d.planGroup) : [d];
      if (group.every((g) => g.status !== 'running')) this.report(d.id);
    }
    for (const worker of this.workers()) this.passOwedBefore(worker);
  }

  /** The person's latest message to the majordomo: delegations made after it share a goal. */
  private goalId(leadId: string): string {
    const msgs = this.deps.repos.messages.list(leadId);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.body.type === 'user' && !m.body.from) return m.id;
    }
    return 'none';
  }

  private workers(): Agent[] {
    return this.deps.agents.list().filter((a) => a.role !== 'lead');
  }

  /** " with tell_papa for <room>", for the agent's room, for a report to say where to tell it. */
  private tellIn(agentId: string): string {
    const worker = this.deps.agents.get(agentId);
    const room = worker && this.deps.agents.roomOf(worker);
    return room ? ` with tell_papa for ${room.name}` : '';
  }

  private roomName(agent: Agent): string {
    return this.deps.agents.roomOf(agent)?.name ?? '(no room)';
  }

  private findRoom(ref: string): Room {
    return byRef(this.deps.rooms.list(), ref, 'room', 'list_rooms', (r) => `${r.id} (${r.path})`);
  }

  private findWorker(ref: string): Agent {
    return byRef(this.workers(), ref, 'agent', 'list_agents', (a) => this.agentLine(a));
  }

  /** An agent told apart from others of its name (older ones, from before names were never reused). */
  private agentLine(a: Agent): string {
    return `${a.id} in ${this.roomName(a)}${a.archivedAt ? `, archived ${iso(a.archivedAt)}` : ''}`;
  }

  /**
   * Any agent whose chat read_chat may read: the majordomo, then workers in
   * the list, then archived ones (their chats stay until their room goes).
   */
  private findChatAgent(ref: string): Agent {
    const lead = this.deps.agents.lead();
    if (lead && (ref === lead.id || nameKey(ref) === 'majordomo')) return lead;
    const named = (a: Agent) => a.id === ref || nameKey(a.name) === nameKey(ref);
    const live = this.workers();
    const archived = this.deps.repos.agents
      .list({ includeArchived: true })
      .filter((a) => a.archivedAt !== null && a.role !== 'lead');
    if (!live.some(named) && archived.some(named))
      return byRef(archived, ref, 'archived agent', 'list_agents', (a) => this.agentLine(a));
    return byRef(live, ref, 'agent', 'list_agents', (a) => this.agentLine(a));
  }

  /** `all` (archived agents too) and `rooms` name who a report in it is from. */
  private chatOf(agent: Agent, all: Agent[], rooms: Room[]): Chat {
    return {
      agent: { id: agent.id, name: agent.name },
      room: agent.role === 'lead' ? '(none: the majordomo)' : this.roomName(agent),
      labels: {
        self: agent.name,
        sender: (b) => senderLabel(b.from, b.fromAgentIds, all, rooms, b.fromRoomIds),
        roomName: (id) => rooms.find((r) => r.id === id)?.name,
        question: (m) => answeredQuestion(this.deps.repos, m.id),
      },
    };
  }

  /** read_chat: reads, and never writes to, the chats it's given. */
  readChat(args: ReadChatArgs): unknown {
    const search = args.search?.trim();
    const all = this.deps.repos.agents.list({ includeArchived: true });
    const rooms = this.deps.rooms.list();
    const store = this.deps.repos.messages;
    if (!args.agent) {
      if (!search) throw new Error('Give agent to read its chat, or search to look through every chat.');
      if (args.message) throw new Error('Give agent with message.');
      return searchChats(
        store,
        all.map((a) => this.chatOf(a, all, rooms)),
        search,
        { ...args, every: true },
      );
    }
    if (args.message && (search || args.before)) throw new Error('Give message alone: it reads one message.');
    const agent = this.findChatAgent(args.agent);
    const chat = this.chatOf(agent, all, rooms);
    const about = {
      agent: agent.name,
      agentId: agent.id,
      room: chat.room,
      engine: agent.engine,
      ...(agent.archivedAt !== null
        ? { archived: true }
        : {
            status: agent.status,
            ...(this.deps.agents.isBusy(agent.id)
              ? { working: "It's working now: what it is writing shows here once written." }
              : {}),
          }),
    };
    if (args.message) return { ...about, message: readMessage(store, chat, args.message) };
    if (search) return { ...about, ...searchChats(store, [chat], search, { ...args, every: false }) };
    return { ...about, ...chatPage(store, chat, args) };
  }

  private requireTime(): TimeKeeper {
    if (!this.deps.time) throw new Error("The app isn't keeping time here.");
    return this.deps.time;
  }

  private requireDelegation(id: string): Delegation {
    const d = this.deps.repos.delegations.get(id);
    if (!d) throw new Error(`No delegation ${id}.`);
    return d;
  }
}
