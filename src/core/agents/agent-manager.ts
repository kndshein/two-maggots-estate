// Owns agent lifecycles: starts engine sessions on demand, persists the
// transcript, and routes permission prompts to the UI (or the majordomo; never
// a plan's approval, which only the person gives).
// Also keeps each engine under its concurrency cap (extra turns queue), gives
// agents in repo rooms their own git worktree, and hands a session over to
// the terminal and back. One agent is the majordomo (role 'lead'): it has no
// room, gets the app's tools, and doesn't count toward the cap. Workers stay in
// the room they were created in: an engine session belongs to its folder, so a
// worker in another room would lose its session anyway.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { DEFAULT_ENGINE_CAP, type EffortLevel } from '../../shared/settings';
import { nameKey } from '../../shared/name-key';
import { NEEDS_ANSWER } from '../../shared/needs-answer';
import { hasAnswers, withAnswers } from '../../shared/questions';
import { toolFile } from '../../shared/tool-input';
import { READ_ONLY_ENGINES, turnFailed } from '../../shared/agent-events';
import { chatEntries, clip, answeredQuestion } from './chat-text';
import { NamePool, type NamePoolDeps } from './name-pool';
import { nameStyle } from './names';
import { Waits } from './waits';
import { headsUpFor } from './heads-up';
import type { Span } from '../time/spans';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import type { Repos } from '../db';
import type { IThreadService } from '../threads/types';
import { appToolName } from '../engines/claude/engine';
import type { EventHub } from '../events/event-hub';
import { isAttached, isRepoRoot, samePath, type RoomRegistry } from '../rooms/room-registry';
import { leadRefusal } from '../dev/serve-guard';
import {
  addRepoWorktree,
  addWorktree,
  agentUncommitted,
  currentBranch,
  fetchRepo,
  ignoredFiles,
  removeEmptyParents,
  repoLabel,
  removeWorktree,
  undoWorktree,
  type SwitchedBranch,
  switchWorktreeBranch,
  uncommittedFiles,
  unreachableNote,
} from '../rooms/worktrees';
import type {
  AgentEvent,
  AgentSession,
  AgentStatus,
  BackgroundTask,
  AppTool,
  EngineId,
  EngineUsage,
  EngineInfo,
  LoginStatus,
  PermissionDecision,
  PermissionRequest,
  PermissionMode,
  StartOptions,
  TurnResult,
} from '../engines/types';
import {
  roleForBody,
  sameIssue,
  type Agent,
  type ChatMessage,
  type RepoWorktree,
  type MessageBody,
  type PermissionContext,
  type QueuedMessage,
  type Room,
  APP_SENDER,
} from '../../shared/models';

/**
 * Tells an agent of a read-only engine what it can do. Windows enforces it
 * (Antigravity's low integrity); this only saves the agent trying.
 */
const READ_ONLY_PROMPT = `\n\nYou only read: files, git and the web. You can't change anything: not the files here, nor the room's repo, its other worktrees or anything else on this computer, nor git's commits, branches or tags. Windows stops any change, so a write that fails is meant to: don't look for another way around it, and say so in your reply if the task needs a change. You can write only in the scratch folder agy gives this conversation (in its \`brain\` folder): for notes, or to try something on a copy (say, \`git archive\` of a branch, unpacked there). You can't fetch either: the app fetches the room's repos before each of your turns, so the remote's branches (like origin/main) are up to date then. \`gh\` and \`git push\` are refused.`;

/** How a worker gets its issue: one that reads Linear, there; one that can't, from its task. */
const LINEAR_READS =
  'A task on an issue comes with the issue as Linear had it then; read the issue and its comments in Linear for anything newer, or when you need them.';
const LINEAR_CARRIED =
  "You can't open Linear: a task on an issue comes with the issue (its description and comments) as Linear had it then. If you need more from Linear, say what in your reply, and the majordomo looks it up.";

/** Tells a workspace agent about its worktrees of the room's attached repos, and how to use them. */
async function repoWorktreesPrompt(
  worktrees: RepoWorktree[],
  room: Pick<Room, 'repos'>,
  readOnly: boolean,
): Promise<string> {
  if (!worktrees.length) return '';
  const line = async (w: RepoWorktree) => {
    const branch = await currentBranch(w.path);
    return `\n- ${w.path}: your worktree of ${w.repo}${branch ? `, on the branch "${branch}"` : ''}`;
  };
  const attached = worktrees.filter((w) => isAttached(room, w.repo));
  const kept = worktrees.filter((w) => !isAttached(room, w.repo));
  // Kept only for its uncommitted changes (syncRepoWorktrees): not for new work.
  const keptWhy = readOnly
    ? ''
    : ': leave them as they are unless the person asks you to finish or discard that work';
  const keptText = kept.length
    ? `\n\nThese worktrees are of repos no longer attached to the room, and stay for now (removing them would delete uncommitted changes or files git ignores, or they couldn't be removed)${keptWhy}.${(await Promise.all(kept.map(line))).join('')}`
    : '';
  if (!attached.length) return keptText;
  const list = (await Promise.all(attached.map(line))).join('');
  if (readOnly) {
    return `\n\nThe room has git repos attached. You have your own worktree of each, which you can read besides this folder:${list}${keptText}`;
  }
  return `\n\nThe room has git repos attached. You have your own worktree of each, which you can work in besides this folder:${list}\nChange a repo only in your worktree of it, never in the repo's own folder: that's the person's checkout, and other agents may work in the same repo. For a task on a Linear issue, switch to the issue's branch in each of these worktrees you change, before changing anything: fetch it from the remote if it's there, else make it from the remote's default branch. If git says the branch is already checked out in another worktree (another agent's, or the person's), don't force it or work around it: say so in your reply.${keptText}`;
}

interface PendingPermission extends PermissionRequest {
  openedAt: number;
  resolve: (d: PermissionDecision) => void;
}

/** An open permission prompt, as the majordomo sees it. */
export type OpenPermission = PermissionRequest & { agentName: string; openedAt: number };

interface LiveAgent {
  session: Promise<AgentSession>;
  /** Open tool cards by toolUseId, so tool_end can update them. */
  tools: Map<string, ChatMessage>;
  /** Its events being handled, once the session started: done when the session has ended. */
  pumping?: Promise<void>;
  /** The model and effort it runs on, as last set (the majordomo's follow the person's settings). */
  config?: string;
  /** Its app tools whose call gets no card (tellsPerson): the tool saves its message itself. */
  uncarded: Set<string>;
}

export const MAJORDOMO_NAME = 'Majordomo';

/** Every source of names came up empty: plain, and says it sorts itself out. */
function noNameFree(why: string): string {
  return (
    `No name is free for a new agent: the app's own have all been used, none are on standby, and making more failed (${why}). ` +
    'Names are never reused, so it can’t be made yet. The app keeps trying to make more by itself: try again in a few minutes.'
  );
}

/** Between messages that go to the majordomo as one turn. */
const TOGETHER = '\n\n---\n\n';

/** How long an app tool waits for its own tool_start (toolStarted). */
const TOOL_START_WAIT_MS = 2_000;

export { APP_SENDER };

/** The person's words that never went to the agent, and why. */
function unsentNote(text: string, reason: string): MessageBody {
  return { type: 'note', text, unsent: { reason } };
}

const CLOSED_WHILE_QUEUED = 'the app closed while it was queued';
/**
 * The person's messages in the majordomo's queue (held, then releasing), kept
 * as they change: a quit marks them unsent itself (shutdown), a crash can't,
 * so the next start does (recover).
 */
const QUEUED_KEY = 'majordomo.queuedUnsaved';
type KeptQueued = { text: string; queuedAt: number } & Pick<SendOptions, 'answering' | 'inThread'>;

/** Statuses of an agent in the middle of a turn. */
const BUSY = new Set<AgentStatus>([
  'thinking',
  'reading',
  'editing',
  'running_command',
  'waiting_permission',
]);

/** A name held for a new agent (AgentManager.holdName): no one else gets it until released. */
export interface HeldName {
  readonly name: string;
  /** Lets it go; a standby name no agent got goes back on standby. Only the first call counts. */
  release(): void;
}

export type { TurnResult };

const MAJORDOMO_PROMPT = `You are the majordomo of Two Maggots Estate: you run a household of coding agents for the person you're talking to. Each agent works in a room (a git repo, where it gets its own worktree and branch, or a workspace folder). Agents run on Claude or Antigravity.

How the person works: plan first, then do. For any goal that isn't a short, direct command:
1. Plan. Call plan with the task and its room. Don't do the work, and don't plan it yourself.
2. Compare. When the plans are in, tell the person, with tell_papa in the plans' thread: "Agreed": what both plans share, written once; "Differs": each point where they differ, with each agent's take labelled (Claude: name / Antigravity: name). If both recommend the same overall approach, say so. If an agent failed or wasn't available, say that. The app's ask to choose a plan is open in that thread already: put it to them with forAsk. Then stop and wait: work can only start once they've written back.
3. Questions. If the person asks about the plans, send each question with delegate (phase: 'plan') to the agent whose plan it's about, by name (both if it's about both), then pass the answers on.
4. Work. When the person chooses, delegate the work (phase: 'work'), by preference to the Claude agent that planned it. If the person chose its plan, it still has it: send just "Go ahead with your plan" and the changes they chose, not the plan again. If they chose the Antigravity plan (or parts of it), send what they chose of it in full. If that agent is busy, any free Claude agent in the room may do it: send it the chosen plan in full, since it never saw it.
Approvals: when the person approves a later step of an issue ahead of time (like "merge it once CI is green" or "then release"), settle the ask with place_message and pass approves with those steps. That step then goes ahead without asking again (list_rooms shows what's approved). Still ask before a new plan choice, a merge or release that wasn't approved, or anything outside the issue.
Short, direct commands from the person (like "rename this file" or "stop the timer") count as already decided: delegate them as work with direct: true, or just do it if it's a Linear or Harvest step.

Linear and Harvest (the person's rules are in their CLAUDE.md):
- If the goal names a Linear issue (like GRN-42), look it up with the Linear tools and pass it as issue on plan, and on delegate's plans and work. Don't invent an issue; if you can't tell which one, ask.
- Set an issue's Linear status when a tool result or a message from the app tells you to, and to its team's completed status when it's done. Status names differ between teams (done may be called "Done" or "Completed"): look up the issue's team's statuses with list_issue_statuses and use the one of the right type.
- Agents don't write to Linear: they say what should change, and you make it. Besides creating and updating issues (save_issue), you may comment (save_comment) and attach files to an issue (create_attachment, or prepare_attachment_upload then create_attachment_from_upload) without asking: the app gives the person a heads-up note for each, so don't tell them again. When the call names an issue by its key (like ABC-12, in issueId or issue), the note goes in your chat and, if the issue has a thread, in that thread too, with a link to the issue when the app knows it. Otherwise (a comment on a project, document or other parent, an issue given by its UUID, or a reply or edit given only parentId or id) it goes in your chat only, with no thread and no link: so name the issue by its key, also with a reply or edit on one (Linear ignores issueId there). Any other Linear write asks them first, and anything that deletes always does.
- The app keeps the time per issue, from the agents' work and the person's (place_message, issue_done): see Threads. When you learn an issue's PR merged, set it to its completed status and call issue_done.
- Harvest runs one timer at a time, so time is logged afterwards. When issue_done or a message from the app gives you time to log, log one entry per line with Harvest's log_time, at the hours and on the date given, with the client and notes as the CLAUDE.md says. The project is that client's only active one (if there are several, ask which with tell_papa, suggesting the one used most recently), and the task is the one used most recently on that project. Business Operations time (the person's, on no issue) comes from the app once a day, per client: log each line on that client's active project (again, ask which if there are several), with the Business Operations task, a short description and no link; time for no client goes on the person's own Freelance project the same way. Don't start or stop timers for agents' work. Say briefly what you logged. You may update an entry (update_time_entry) without asking: get it from Harvest first (list_time_entries, as you check it isn't invoiced), and the app gives the person a heads-up note with its hours before and after, so don't tell them again. Deleting an entry asks them first: Harvest can't undo it.

Agents and rooms:
- Use list_rooms and list_agents to see what there is.
- Talking to the person, call agents by name, never by id. A new agent never gets a name any agent has had, so a name means one agent (only some older ones share a name: the app then asks for the id).
- Rooms have a limit on issues in flight, and plan and delegate queue what would go over it. When the app tells you about queued work, do what its message says. An issue that's Urgent in Linear skips the room's limit (never the engine's cap): when a tool result says it started over the limit, tell the person. If the room's crew is all busy, urgent work may bring in a helper: an extra agent for that issue only, archived once the issue is done or released.
- Give each task enough context to do alone: the goal, what "done" looks like, and anything the agent can't see. A task on an issue (issue on plan or delegate) goes with that issue as Linear has it (description, Agent notes, comments), and Claude agents read Linear themselves: don't copy the issue into the task. If Linear can't be reached then, the agent is told so, and one that needs the issue and can't read Linear says so in its reply: then send it what it needs from the issue. Split big goals across agents when the parts are independent.
- Don't poll: you get a message when an agent finishes (or all plans are in), with its answer (or each plan), whole unless it says it was cut.
- read_chat reads any agent's chat, with what the person wrote to it directly, without disturbing it. When the person refers to something said in an agent's chat, or you need what an agent said, read it rather than asking the agent to repeat it. list_agents says when the person last wrote to each (personWroteAt).
- Agents run in auto mode. When a tool permission prompt opens on a task you handed out, you get a message: see answer_permission. When an agent asks the person questions, they come to you, as its ask: the person doesn't see it until you put it to them (tell_papa forAsk), or you answer it from what they've said (answer_agent).
- The person may write to an agent directly, or answer it from Needs-you. While an issue or plan you handed it is in flight, you get their words and its reply, in one message, until the issue is done or released. They've seen both, so don't tell them again: settle the asks their words settle (place_message), ask again any of yours they change, stop or start what follows from it, or if nothing does, end in a few words.
- Coordinate rather than doing repo work yourself: for a question about a room's code that isn't about a plan (step 3), ask an agent there (delegate, phase: 'ask') rather than reading or searching it yourself. Your own folder is only a scratch space.

Threads: everything the person and the agents say is in a thread: an issue's (its own, made when first named), or one about no issue (a plan before its issue is known, a question, Harvest), titled when you make it. A thread holds the messages about it from every chat, and its asks: the questions waiting on an answer, yours, the agents' (their questions and prompts) and the app's (plans to choose, queued work to start). Needs-you lists the asks waiting on the person: yours, the app's, and an agent's once you put it to them (until then an agent's waits on you, except a plan to approve or a prompt only the person may answer). list_threads shows every open ask with its id and whom it waits on, and read_thread a thread's whole history.
- The person's messages: start every reply to one by placing it with place_message: the threads it's about (an issue's thread puts their time on the issue; a thread on no issue keeps it until it gets one; name clients only for a client's work outside any thread), the asks it settles, each with their words that settle it, and any later steps of an issue it approves ahead. Be exact: never guess which thread a message is about or what it settles; if it isn't clear, give unclear: true and ask. One message may be about several threads and settle several asks, across rooms, part of one, or none: never take one message as answering exactly one ask. Then send each agent only the part about its own work: one whose ask the person didn't answer gets nothing from it, and stays waiting.
- Telling the person: tell each thread's news (a report on its work, plans compared, a question about it) with tell_papa in that thread, one call per thread (calls for several threads may go together). It shows in your chat as your own message, in its thread, and the reports you read this turn fold under it. Tell last: first do the turn's other work (placing, handing out, answering agents), then call tell_papa, then end the turn with no text after it, since its message is your reply and more would say it again. What's about no thread (a general update) goes in your reply as text, written before any tell_papa; never a question.
- Questions for the person: every one is an ask, never only in your reply or a tell_papa's text, which put it nowhere they'd answer it. Give tell_papa asks: a question of yours (with options when the choice is clear); one of your open questions in that thread asked again or added to, its id as updates, so it stays one card (once an agent answered their question about it, say, or with the links you said would come); or an agent's or the app's open ask put to them as it is, with forAsk. Plans you compare, queued work to start and an agent's question are asks already: put them to the person with forAsk, never as a question of your own. If your reply or a tell_papa's text asks something and you raised no ask that turn, the app sends you back to ask it.
- Notices: something the person should know that isn't a question (a change of plan they'd want to hear about, something that went wrong they should look at) goes in tell_papa's asks as a notice, in one line: it waits on them, turning its room's card yellow, until they mark it seen. Routine news (a report, work done) is no notice: tell it as usual.
- Answers: an ask the person answers in Needs-you or in its thread goes to whoever asked it, and closes. An answer to one of yours comes to you as their message, placed already: it answers that ask only. An agent's question they answered in what they told you: pass it on with answer_agent, quoting their words; tool prompts are answer_permission's. Your own question their words settle: settle it with place_message (settles). Handing out more work on an issue settles none of its asks: only the person's words do, or the issue being done, released or dropped from the queue. A plan's ask closes once you hand out the work they chose on its issue; the app's queued-work asks close once the work starts or is dropped, or the room fills. So don't end your reply to an answer with its ask simply left: settle it, hand out what it needs, or reply to them with tell_papa giving its id as updates (an answer to their question, what's still missing).
- Handing out: plan and delegate take the thread with no issue (an issue is its own thread): the plan with no issue yet, or a question's thread, so the plans and the answer show there. Before you instruct an agent from the person's message, place it in the agent's thread with place_message: the app refuses instructions from words placed only in another thread.`;

/** A queued message the person took back (to edit, say): it was dropped, but nothing failed. */
export class TakenBack extends Error {
  constructor() {
    super('The person took it back.');
  }
}

export interface SendOptions {
  /** Who sent it when it isn't the person (the majordomo, a worker reporting, the app). */
  from?: string;
  /** The agents it's from, when it's from agents: the chat labels it with their rooms. */
  fromAgentIds?: string[];
  /** The rooms a message from the app is about: the chat labels it with them, and ties the reply to them. */
  fromRoomIds?: string[];
  /** To the majordomo mid-reply: stop that reply and send this straight after, ahead of the queue. */
  now?: boolean;
  /** When the person wrote it, if it waited in the majordomo's queue. */
  queuedAt?: number;
  /** Called with it, saved, once the agent's session took it (for the majordomo, maybe after a wait); not if sending fails. */
  onDeliver?: (message: ChatMessage) => void;
  /**
   * Called if it leaves the majordomo's queue without being delivered (taken
   * back, the app closing, a failure): the person's own `send` has returned by
   * then, so this is how whoever waits on onDeliver stops waiting.
   */
  onDropped?: (err: Error) => void;
  /**
   * The ask this is the person's answer to: linked `answers` to it as it's
   * saved, so it shows as that answer and isn't taken as the person writing
   * to the agent (NeedsYou.wroteTo).
   */
  answering?: string;
  /** The thread the person wrote this in: linked `in` it as it's saved, like `answering`. */
  inThread?: string;
  /**
   * Put before the text for the engine only, never saved: what the app tells
   * the agent about the message (which decision an answer is to), so the
   * person's saved words stay only theirs.
   */
  preface?: string;
  /** The person has seen what it says: the turn it starts raises no "finished" card of its own. */
  quiet?: boolean;
  /**
   * Work on another Linear issue (its id) than the agent's session was for: it
   * starts on a fresh session with a recap, so the old issue's context isn't
   * carried (and re-read on every call) through the new one.
   */
  newIssue?: string;
}

/**
 * What runs alongside agents' work (dev servers, and what sessions leave
 * running): set once those services exist.
 */
export interface WorkerHooks {
  /** A worker's session extras, for engines with `mcpTools`: tools, a shell guard and a prompt line. */
  session(agent: Agent): {
    appTools: AppTool[];
    shellGuard?: (command: string) => string | null;
    prompt: string;
  };
  /** Its session stopped processes it left behind (or couldn't). */
  leftovers(agentId: string, text: string): void;
  /** Runs `fn` (a branch switch) with the agent's dev server stopped, and starts it again after. */
  aroundBranch<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Before its worktree goes: what runs from it stops. With `path`, one of its
   * worktrees of attached repos, which no dev server runs from, so only what
   * its ended sessions left running needs stopping.
   */
  releaseWorktree(agentId: string, path?: string): Promise<void>;
  /** The room's agents have stopped and it's about to go. */
  roomRemoved(roomId: string): Promise<void>;
  /** Its session or some of its background work ended: look for what that left running. */
  ended(agentId: string): void;
}

export interface AgentManagerDeps {
  repos: Repos;
  rooms: RoomRegistry;
  hub: EventHub;
  engines: Partial<Record<EngineId, EngineInfo>>;
  /** Latest login check per engine. Agents only start when it is ok. */
  loginStatus: (engine: EngineId) => LoginStatus | undefined;
  /** Where agents' git worktrees go. Without it, agents work in the room folder itself. */
  worktreesDir?: string;
  /**
   * Each engine's cap (the person's setting): turns it runs at once, while more
   * wait in a queue. The majordomo's tasks out per engine use it too.
   */
  cap?: (engine: EngineId) => number;
  /** The permission mode new agents start in (the person's setting). */
  newAgentMode?: () => PermissionMode;
  /** The majordomo's own folder (it has no room). */
  leadDir?: string;
  /** The majordomo's model and effort (the person's settings); unset: the defaults. */
  leadConfig?: () => { model?: string; effort?: EffortLevel };
  /** Making up standby names once the app's own run out (NamePool); tests set a small pool and short waits. */
  names?: Pick<NamePoolDeps, 'ask' | 'size' | 'retryMs'>;
  /** The clock what agents wait on is timed by: the time keeper's, whose time it comes off. */
  now?: () => number;
  /** Fetches a repo for agents that can't (read-only engines'). Says why, if it couldn't. Default: git fetch. */
  fetchRepo?: (repo: string) => Promise<string | undefined>;
}

function callEach<A extends unknown[]>(listeners: Array<(...args: A) => void>, ...args: A): void {
  for (const l of listeners) {
    try {
      l(...args);
    } catch {
      // A listener's failure mustn't break the agent's event stream.
    }
  }
}

export class AgentManager {
  private live = new Map<string, LiveAgent>();
  private pending = new Map<string, PendingPermission>();
  /** Agents with a turn under way, and its slot (takeSlot): they count toward their engine's cap. */
  private running = new Map<string, symbol>();
  /** A turn's first message on its way (openTurn), settled once it's sent or failed. */
  private opening = new Map<string, Promise<void>>();
  /** Agents waiting for a free slot, oldest first, with what they were sent. */
  private queue: Array<{ agentId: string; texts: string[]; saved: ChatMessage[] }> = [];
  /** Recaps for fresh sessions not started yet, taken when the old session ended. */
  private recaps = new Map<string, string>();
  /** Sessions being ended for a new issue: anything sent meanwhile waits for the fresh one. */
  private resets = new Map<string, Promise<void>>();
  /**
   * The majordomo's queue: messages that came while it was mid-reply, oldest
   * first, the person's and the app's alike. The engine decides whether a
   * message sent mid-reply joins that reply or starts the next one, and the app
   * can't tell which; queued, each of the person's starts a reply of its own, so
   * what that reply is about is known, and reports waiting together share one
   * (see releaseHeld). The person can still
   * jump the queue (`now`): the reply under way stops and theirs goes next.
   */
  private held: Array<{
    id: string;
    text: string;
    opts: SendOptions;
    queuedAt: number;
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];
  /** The person's message that has left `held` and isn't in the transcript yet. */
  private releasing: { text: string; opts: SendOptions; queuedAt: number } | null = null;
  /** Words that never went and couldn't be noted at this start (recover): kept to note on the next. */
  private unnoted: KeptQueued[] = [];
  /** Agents whose session is open in the terminal: chat can't drive it meanwhile. */
  private inTerminal = new Set<string>();
  /** Branches being switched to, to the agent switching: held from the check until the switch is saved. */
  private switchingTo = new Map<string, string>();
  /**
   * Tool calls whose tool_start has been handled, by tool_use id, with the card
   * saved for it (null: none, like tell_papa's), until their tool_end. See toolStarted.
   */
  private started = new Map<string, { agentId: string; card: ChatMessage | null }>();
  private startWaiters = new Map<string, Array<(m: ChatMessage | null) => void>>();
  /** The majordomo's tools; set once the lead service exists. */
  private leadTools: (() => AppTool[]) | null = null;
  /** The majordomo while its old session stops for a fresh one: messages wait in `held`. */
  private freshening = new Set<string>();
  /** What's under way, for a majordomo session that starts fresh; set once the lead service exists. */
  private leadBriefing: (() => string) | null = null;
  /** What sends the majordomo back as its turn would end; set once the lead service exists. */
  private leadStopCheck: ((lastText?: string) => string | undefined) | null = null;
  private hooks: WorkerHooks | null = null;
  private threads: Pick<IThreadService, 'neverWent' | 'roomRemoved' | 'majordomoWrote'> | null = null;
  private turnListeners: Array<(agentId: string, result: TurnResult) => void> = [];
  private promptListeners: Array<(p: OpenPermission) => void> = [];
  private usageListeners: Array<(engine: EngineId, usage: EngineUsage) => void> = [];
  private backgroundListeners: Array<(agentId: string) => void> = [];
  private waitListeners: Array<(agentId: string, serverTime: Span[], now: number) => void> = [];
  private stoppingListeners: Array<(agentId: string, stopping: Promise<void>) => void> = [];
  private sessionErrorListeners: Array<(agentId: string, message: string) => void> = [];
  /** The work each agent's session runs in the background and the commands holding its turn, servers told apart. */
  private readonly waits: Waits;
  /**
   * Per agent: the background work that ended since its last turn began, as
   * the engine summed it up (it may start a turn about that).
   */
  private ended = new Map<string, string[]>();
  /** Event pumps still running, so shutdown can wait for their last events. */
  private pumps = new Set<Promise<void>>();
  /** Names (lower case) of agents being made: not in the database until their worktree is made. */
  private naming = new Set<string>();
  /** Standby names, one pool per kind of name (nameStyle). */
  private pools = new Map<string, NamePool>();
  /** Agents whose attached-repo worktrees are being brought up to date (prepareRepoWorktrees). */
  private preparing = new Map<string, Promise<RepoWorktree[]>>();
  /**
   * The notes syncRepoWorktrees last posted per agent about what still holds
   * (a repo gone, a worktree kept): each is posted when it starts to hold, not
   * at every session start.
   */
  private repoNotes = new Map<string, Set<string>>();
  /** Agents being archived, or their room removed: their worktrees are going, so none are made for them. */
  private archiving = new Set<string>();
  private closing = false;

  constructor(private readonly deps: AgentManagerDeps) {
    this.waits = new Waits({ check: (id) => void this.checkServing(id), now: () => this.now() });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Gives the majordomo its tools (from its next session on). */
  setLeadTools(tools: () => AppTool[]): void {
    this.leadTools = tools;
  }

  /** What a fresh majordomo session starts knowing about the work under way. */
  setLeadBriefing(briefing: () => string): void {
    this.leadBriefing = briefing;
  }

  /** Checks each turn of the majordomo's as it would end (from its next session on): see StartOptions.onStop. */
  setLeadStopCheck(check: (lastText?: string) => string | undefined): void {
    this.leadStopCheck = check;
  }

  /** The threads, told when the person's words never went (set before recover, which may find some) and of a room removed. */
  setThreads(threads: Pick<IThreadService, 'neverWent' | 'roomRemoved' | 'majordomoWrote'>): void {
    this.threads = threads;
  }

  /** Dev servers and cleanup (from each worker's next session on, for its tools). */
  setWorkerHooks(hooks: WorkerHooks): void {
    this.hooks = hooks;
  }

  /**
   * Starts the majordomo on a fresh session next time it's sent something, told
   * what's under way rather than the whole conversation. The chat stays.
   */
  async freshLeadSession(agentId: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (agent.role !== 'lead') throw new Error('Only the majordomo starts fresh this way.');
    if (this.running.has(agentId) || this.held.length || this.freshening.has(agentId)) {
      throw new Error(`${agent.name} is replying. Wait for it to finish, or stop it, first.`);
    }
    // While the old session stops, what's sent waits in the queue for the new one.
    this.freshening.add(agentId);
    try {
      const live = this.live.get(agentId);
      if (live) {
        await this.stop(agentId);
        // Its end (status, turn bookkeeping) must be over before the new session begins.
        await live.pumping;
      }
      this.deps.repos.agents.setSessionId(agentId, null);
      this.setStatus(agentId, 'idle');
      this.note(
        agentId,
        'Started a fresh session. The chat above stays here, but the majordomo no longer has it in mind: it starts with a summary of the work under way.',
      );
      this.publishAgents();
    } finally {
      this.freshening.delete(agentId);
      this.releaseHeld(agentId);
    }
  }

  /** Calls `listener` when an engine reports the account's plan or usage limits. */
  onUsage(listener: (engine: EngineId, usage: EngineUsage) => void): void {
    this.usageListeners.push(listener);
  }

  /** Calls `listener` whenever an agent's turn ends. */
  onTurnEnd(listener: (agentId: string, result: TurnResult) => void): void {
    this.turnListeners.push(listener);
  }

  /**
   * Calls `listener` when an agent's session reports an error outside a turn
   * (it crashed, or was stopped, between turns). Errors in a turn come with its
   * end: an engine marks a turn it starts by itself as working by its first event.
   */
  onSessionError(listener: (agentId: string, message: string) => void): void {
    this.sessionErrorListeners.push(listener);
  }

  /** Calls `listener` whenever an agent's background work changes, or some of it ends. */
  onBackgroundChange(listener: (agentId: string) => void): void {
    this.backgroundListeners.push(listener);
  }

  /**
   * Calls `listener` when what an agent waits on changes (turnDoes,
   * backgroundWorks), or a server is found among what it waited on:
   * `serverTime` is when it waited on nothing else since that started
   * listening, up to `now`, which isn't work.
   */
  onWaitChange(listener: (agentId: string, serverTime: Span[], now: number) => void): void {
    this.waitListeners.push(listener);
  }

  /**
   * Calls `listener` as an agent's background work is being stopped (the
   * person's Stop, stop_background, an interrupt or cancel, or the app after a
   * turn's error), before it ends; `stopping` settles once it has, or rejects
   * if it couldn't be.
   */
  onBackgroundStopping(listener: (agentId: string, stopping: Promise<void>) => void): void {
    this.stoppingListeners.push(listener);
  }

  /** Calls `listener` whenever an agent's permission prompt opens. */
  onPermissionPrompt(listener: (p: OpenPermission) => void): void {
    this.promptListeners.push(listener);
  }

  /** The majordomo, if there is one. */
  /** The engines agents can run on, and whether each is signed in. */
  engines(): Array<{ id: EngineId; name: string; ready: boolean; detail: string }> {
    return Object.values(this.deps.engines).map((e) => {
      const login = this.deps.loginStatus(e.id);
      return {
        id: e.id,
        name: e.displayName,
        ready: login?.ok === true,
        detail: login?.detail ?? 'Not checked yet.',
      };
    });
  }

  lead(): Agent | undefined {
    return this.list().find((a) => a.role === 'lead');
  }

  /** Makes sure the majordomo exists. There is always exactly one. */
  ensureLead(): Agent {
    const existing = this.lead();
    if (existing) return existing;
    const agent = this.deps.repos.agents.create({
      roomId: null,
      name: MAJORDOMO_NAME,
      engine: 'claude',
      role: 'lead',
    });
    this.publishAgents();
    return agent;
  }

  get(agentId: string): Agent | undefined {
    const agent = this.deps.repos.agents.get(agentId);
    return agent && !agent.archivedAt ? agent : undefined;
  }

  /** The room the agent is in (none for the majordomo). */
  roomOf(agent: Agent): Room | undefined {
    return agent.roomId ? this.deps.rooms.get(agent.roomId) : undefined;
  }

  /**
   * Brings a workspace agent's worktrees in line with its room's attached repos
   * (ME-90), before its session or terminal starts: makes the missing ones,
   * removes clean ones of repos detached since, and keeps any with uncommitted
   * changes, saying so in its chat. A repo whose folder is gone (or no longer a
   * repo) is skipped, with a note. Making one fails: those just made are taken
   * back. Returns the worktrees it works in.
   */
  private prepareRepoWorktrees(agent: Agent): Promise<RepoWorktree[]> {
    if (this.archiving.has(agent.id)) return Promise.reject(this.goingError(agent));
    const running = this.preparing.get(agent.id);
    if (running) return running;
    const preparing = this.syncRepoWorktrees(agent).finally(() => this.preparing.delete(agent.id));
    this.preparing.set(agent.id, preparing);
    return preparing;
  }

  /** Removes a worktree, and the folders above it that leaves empty. */
  private async removeWorktree(repo: string, path: string): Promise<void> {
    await removeWorktree(repo, path);
    if (this.deps.worktreesDir) removeEmptyParents(path, this.deps.worktreesDir);
  }

  private async syncRepoWorktrees(agent: Agent): Promise<RepoWorktree[]> {
    const room = this.roomOf(agent);
    const root = this.deps.worktreesDir;
    const { repoWorktrees: had } = this.requireAgent(agent.id);
    if (!room || !root) return had;
    /** What still holds, posted once (repoNotes). */
    const notes: string[] = [];
    /** What just happened, posted each time, once it has. */
    const news: string[] = [];
    const kept: RepoWorktree[] = [];
    /** Repos whose worktree was deleted outside the app. */
    const gone: string[] = [];
    for (const w of had) {
      if (isAttached(room, w.repo)) {
        if (existsSync(w.path)) kept.push(w);
        else {
          // Deleted outside the app: made again below, and forgotten once that's done.
          await this.removeWorktree(w.repo, w.path).catch(() => undefined);
          gone.push(w.repo);
        }
        continue;
      }
      const files = await uncommittedFiles(w.path).catch(() => null);
      // Ignored files (.env, node_modules) would go with it unasked: the archive dialog warns of them, this can't.
      const ignored = files?.length === 0 ? await ignoredFiles(w.path).catch(() => null) : [];
      const stays = `${w.repo} is no longer attached to ${room.name}, but ${agent.name}'s worktree of it at ${w.path}`;
      const until = "so it stays until it's archived, or the changes are committed or discarded.";
      if (files?.length === 0 && ignored?.length === 0) {
        try {
          await this.hooks?.releaseWorktree(agent.id, w.path);
          await this.removeWorktree(w.repo, w.path);
          this.deps.repos.agents.removeRepoWorktree(agent.id, w.repo);
          continue;
        } catch (err) {
          notes.push(`${stays} couldn't be removed (${(err as Error).message}), so it stays for now.`);
        }
      } else if (!files) {
        notes.push(`${stays} couldn't be checked for changes, ${until}`);
      } else if (files.length) {
        notes.push(`${stays} has uncommitted changes, ${until}`);
      } else {
        notes.push(
          ignored
            ? `${stays} has files git ignores (like ${ignored.slice(0, 3).join(', ')}), which removing it would delete, so it stays until it's archived.`
            : `${stays} couldn't be checked for files git ignores, so it stays until it's archived.`,
        );
      }
      kept.push(w);
    }
    const made: (RepoWorktree & { branch: string })[] = [];
    try {
      for (const repo of room.repos) {
        if (!isRepoRoot(repo)) {
          notes.push(
            `${repo} is attached to ${room.name} but isn't a git repo there any more, so ${agent.name} works without it.`,
          );
          continue;
        }
        if ([...kept, ...made].some((w) => samePath(w.repo, repo))) continue;
        const wt = await addRepoWorktree({ repo, root, roomId: room.id, agentName: agent.name });
        made.push({ repo, ...wt });
        if (gone.some((g) => samePath(g, repo))) {
          news.push(
            `${agent.name}'s worktree of ${repo} was gone, so a new one was made at ${wt.path} on the branch ${wt.branch}. Any commits on its old branch are still in the repo.`,
          );
        }
      }
      // In the try: if it fails, the worktrees just made go too, rather than stay unrecorded.
      // The gone ones are forgotten only with it, so after a failure the next try sees them gone, and says so then.
      this.deps.repos.agents.addRepoWorktrees(
        agent.id,
        made.map(({ repo, path }) => ({ repo, path })),
        gone,
      );
    } catch (err) {
      const left: typeof made = [];
      await Promise.all(
        made.map(async (m) => {
          try {
            await undoWorktree(m.repo, m);
            removeEmptyParents(m.path, root);
          } catch {
            left.push(m);
          }
        }),
      );
      this.keepLeftovers(agent, left);
      throw err;
    } finally {
      this.postRepoNotes(agent.id, notes);
    }
    for (const text of news) this.note(agent.id, text);
    if (made.length || kept.length !== had.length) this.publishAgents();
    const missing = (w: RepoWorktree) => isAttached(room, w.repo) && !isRepoRoot(w.repo);
    return this.requireAgent(agent.id).repoWorktrees.filter((w) => !missing(w));
  }

  /**
   * Worktrees made for the agent that couldn't be taken back after a later
   * step failed: recorded as its own, so archiving it or removing the room
   * removes them, rather than left on disk unknown. If even that fails, the
   * person is told what to remove.
   */
  private keepLeftovers(agent: Agent, left: (RepoWorktree & { branch: string })[]): void {
    if (!left.length) return;
    let recorded = true;
    try {
      // A remade one replaces the record of the one that was gone.
      this.deps.repos.agents.addRepoWorktrees(
        agent.id,
        left.map(({ repo, path }) => ({ repo, path })),
        left.map((m) => m.repo),
      );
    } catch {
      recorded = false;
    }
    for (const m of left) {
      this.note(
        agent.id,
        recorded
          ? `${agent.name}'s new worktree of ${m.repo} at ${m.path} couldn't be taken back after that failed, so it's kept as its worktree of that repo.`
          : `${agent.name}'s new worktree of ${m.repo} at ${m.path} couldn't be taken back or recorded after that failed: remove that folder, and the branch ${m.branch} in ${m.repo}, if they're still there.`,
      );
    }
    if (recorded) this.publishAgents();
  }

  private goingError(agent: Agent): Error {
    return new Error(`${agent.name}'s worktrees are being removed.`);
  }

  /** Posts the notes that weren't posted last time, and remembers these for next time. */
  private postRepoNotes(agentId: string, notes: string[]): void {
    const before = this.repoNotes.get(agentId);
    for (const text of notes) if (!before?.has(text)) this.note(agentId, text);
    if (notes.length) this.repoNotes.set(agentId, new Set(notes));
    else this.repoNotes.delete(agentId);
  }

  /**
   * Puts the agent's worktree on `branch` (a Linear issue's branch). Only for
   * an agent with a worktree, and not while it works or is in the terminal.
   * With it, `note` says what the agent should know about where the branch
   * came from (unreachableNote), if anything.
   */
  async useBranch(agentId: string, branch: string): Promise<{ agent: Agent; note?: string }> {
    const agent = this.requireAgent(agentId);
    const room = this.roomOf(agent);
    if (!agent.worktreePath || !room) return { agent }; // A workspace folder: no branch of its own.
    if (agent.branch === branch) return { agent };
    if (this.isBusy(agentId) || this.inTerminal.has(agentId)) {
      throw new Error(`${agent.name} is busy, so its branch can't change now.`);
    }
    // A second switch would start from the branch the first is leaving, and the last one saved would win.
    if ([...this.switchingTo.values()].includes(agentId)) {
      throw new Error(`${agent.name} is already switching branches. Try again when it's done.`);
    }
    const switching = this.switchingTo.get(branch);
    const holder = switching
      ? (this.deps.repos.agents.get(switching)?.name ?? 'Another agent')
      : this.list().find((a) => a.id !== agentId && a.branch === branch && a.worktreePath)?.name;
    if (holder) throw new Error(`${holder} already works on ${branch}; give the task to it instead.`);
    // Held from the check (no await between) until saved, so a switch alongside sees it.
    this.switchingTo.set(branch, agentId);
    let switched: SwitchedBranch;
    try {
      const worktree = agent.worktreePath;
      const switchBranch = () =>
        switchWorktreeBranch({ repo: room.path, worktree, branch, oldBranch: agent.branch });
      // On Windows a server running from the worktree locks files the switch rewrites.
      switched = await (this.hooks ? this.hooks.aroundBranch(agentId, switchBranch) : switchBranch());
      this.deps.repos.agents.setWorktree(agentId, agent.worktreePath, branch);
    } finally {
      this.switchingTo.delete(branch);
    }
    this.publishAgents();
    return { agent: this.requireAgent(agentId), note: unreachableNote(switched) };
  }

  /** It has a turn running or waiting in the queue. */
  isBusy(agentId: string): boolean {
    return this.running.has(agentId) || this.queue.some((q) => q.agentId === agentId);
  }

  /** Its session is being ended for a new issue: what it's sent now waits for the fresh one. */
  isResetting(agentId: string): boolean {
    return this.resets.has(agentId);
  }

  /** What its session runs in the background now. */
  backgroundTasks(agentId: string): BackgroundTask[] {
    return this.waits.background(agentId);
  }

  /**
   * What it runs in the background that it waits on: all of it but servers (a
   * task found listening on a port), which run until stopped, so nobody waits
   * on them to end. The one definition of waiting on background work: its
   * status (and so its time), its task held open, the long-running checks, and
   * whether it can be archived or have its terminal opened all go by this.
   */
  awaitedBackground(agentId: string): BackgroundTask[] {
    return this.backgroundTasks(agentId).filter((t) => !this.isServer(agentId, t.id));
  }

  /**
   * What its turn does: works, waits (only on commands, or on background work
   * beside a server), or neither, held open by nothing but servers, which run
   * until stopped.
   */
  turnDoes(agentId: string): 'works' | 'waits' | null {
    const held = this.waits.heldBy(agentId);
    if (!held) return 'works';
    return held === 'commands' || this.backgroundWorks(agentId) ? 'waits' : null;
  }

  /**
   * Whether any background work it waits on gets anywhere now. A subagent
   * sitting on a server of its own doesn't, so that isn't time, but it's still
   * awaited: it goes on once its command is cut off or moved to the background.
   */
  backgroundWorks(agentId: string): boolean {
    return this.waits.backgroundWorks(agentId);
  }

  /** Whether that task of its is a server (see awaitedBackground). */
  isServer(agentId: string, taskId: string): boolean {
    return this.waits.isServer(agentId, taskId);
  }

  /** Looks for servers among the commands it waits on. Runs by itself while there are any (see Waits). */
  async checkServing(agentId: string): Promise<void> {
    const live = this.live.get(agentId);
    if (!live || this.closing) return;
    const at = this.now();
    let found: Map<string, number>;
    try {
      const session = await live.session;
      if (!session.serving) return;
      found = await session.serving();
    } catch {
      return; // The next check may see it.
    }
    if (this.live.get(agentId) !== live) return;
    // One moment for all of it: what's taken off ends where the time counted does.
    const now = this.now();
    const serverTime = this.waits.found(agentId, found, at, now);
    if (!serverTime) return;
    callEach(this.waitListeners, agentId, serverTime, now);
    this.syncWaiting(agentId);
    this.emitBackground(agentId);
  }

  /** Between turns, its status says whether it waits on background work. */
  private syncWaiting(agentId: string): void {
    if (this.running.has(agentId)) return;
    const status = this.deps.repos.agents.get(agentId)?.status;
    const waits = this.awaitedBackground(agentId).length > 0;
    if (waits && status === 'idle') this.setStatus(agentId, 'waiting_background');
    if (!waits && status === 'waiting_background') this.setStatus(agentId, 'idle');
  }

  /** How the background tasks that ended since its last turn began went, as the engine summed them up. */
  endedBackground(agentId: string): string[] {
    return this.ended.get(agentId) ?? [];
  }

  private waitingMessage(agent: Agent, before: string): string {
    const what = this.awaitedBackground(agent.id)
      .map((t) => t.description)
      .join('; ');
    return `${agent.name} is waiting on work it runs in the background (${what}). Wait for it to finish, or interrupt it, before ${before}.`;
  }

  /** Between turns, with work still running in the background. */
  isWaiting(agentId: string): boolean {
    return !this.isBusy(agentId) && this.awaitedBackground(agentId).length > 0;
  }

  /** Its last reply in chat, if any. */
  lastReply(agentId: string): string | null {
    const b = this.lastReplyMessage(agentId)?.body;
    return b?.type === 'assistant' ? b.text : null;
  }

  /** Its last reply in chat; with `roomId`, its last message about that room (the majordomo's tell_papa). */
  lastReplyMessage(agentId: string, roomId?: string): ChatMessage | undefined {
    return this.deps.repos.messages.latest(agentId, 'reply', roomId);
  }

  /**
   * Puts a message from the agent in its chat, as one of its replies: for the
   * majordomo's tell_papa, about `roomId` if given.
   */
  tell(agentId: string, text: string, roomId?: string): ChatMessage {
    return this.addMessage(agentId, { type: 'assistant', text, ...(roomId ? { roomId } : {}) });
  }

  /**
   * Waits until the tool call's tool_start has been handled (its card saved,
   * where it gets one): the SDK can run an app tool before the event pump gets
   * to the text and card ahead of it. Never longer than `TOOL_START_WAIT_MS`.
   * Resolves with the card, if it has one.
   */
  toolStarted(toolUseId: string): Promise<ChatMessage | undefined> {
    const known = this.started.get(toolUseId);
    if (known) return Promise.resolve(known.card ?? undefined);
    return new Promise((resolve) => {
      const done = (m: ChatMessage | null) => {
        clearTimeout(timer);
        resolve(m ?? undefined);
      };
      const timer = setTimeout(() => {
        const list = this.startWaiters.get(toolUseId)?.filter((w) => w !== done);
        if (list?.length) this.startWaiters.set(toolUseId, list);
        else this.startWaiters.delete(toolUseId);
        resolve(this.started.get(toolUseId)?.card ?? undefined);
      }, TOOL_START_WAIT_MS);
      this.startWaiters.set(toolUseId, [...(this.startWaiters.get(toolUseId) ?? []), done]);
    });
  }

  /** When the person last wrote to it (not the majordomo or the app), if ever. */
  lastFromPerson(agentId: string): number | null {
    return this.deps.repos.messages.latest(agentId, 'fromPerson')?.createdAt ?? null;
  }

  /**
   * Where the person's latest message to it stands among all messages stored
   * (0: none). Unlike the time, it orders two within one millisecond.
   */
  lastFromPersonSeq(agentId: string): number {
    return this.deps.repos.messages.latest(agentId, 'fromPerson')?.seq ?? 0;
  }

  /** What its latest turn's error said, if that turn failed with one. */
  turnError(agentId: string): string | null {
    const msgs = this.deps.repos.messages.list(agentId);
    let i = msgs.length - 1;
    const end = msgs[i]?.body;
    if (end?.type === 'turn_end') {
      if (end.text) return end.text;
      i--;
    }
    // Back to where the turn began: an error only it reported (a crash, say).
    for (; i >= 0; i--) {
      const b = msgs[i]?.body;
      if (!b || b.type === 'user' || b.type === 'turn_end') break;
      if (b.type === 'error') return b.message;
    }
    return null;
  }

  /**
   * The majordomo answers a worker's permission prompt for the person. Never a
   * plan's approval, nor its own prompt. Says so in the worker's chat.
   */
  answerPermissionForPerson(requestId: string, allow: boolean, reason?: string): OpenPermission {
    const p = this.openPermissions().find((o) => o.requestId === requestId);
    if (!p) throw new Error('That permission prompt is no longer open. list_agents shows the open ones.');
    const only = this.onlyThePerson(p);
    if (only) throw new Error(`${only}: leave it to them.`);
    const why = reason?.trim();
    this.respondPermission(
      requestId,
      allow
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: `The majordomo denied this for the person${why ? `: ${why}` : '.'}` },
    );
    this.note(
      p.agentId,
      `${MAJORDOMO_NAME} ${allow ? 'allowed' : 'denied'} ${p.tool} for you${why ? `: ${why}` : '.'}`,
    );
    return p;
  }

  /**
   * Answers an agent's questions (one answer per question, in order). `passedOn`
   * is the person's words the majordomo quoted when passing their answer on;
   * without it the person answered in the app.
   */
  answerQuestion(requestId: string, answers: string[], passedOn?: { quote: string }): OpenPermission {
    const p = this.openPermissions().find((o) => o.requestId === requestId);
    if (!p) throw new Error('That question is no longer open. list_agents shows the open ones.');
    if (!p.questions) throw new Error(`That's ${p.agentName}'s ${p.tool} prompt, not a question.`);
    this.respondPermission(requestId, {
      behavior: 'allow',
      updatedInput: withAnswers(p.input, p.questions, answers),
    });
    if (passedOn) {
      this.note(p.agentId, `${MAJORDOMO_NAME} passed on your answer: “${passedOn.quote.trim()}”`);
    }
    return p;
  }

  /**
   * Why only the person may answer this prompt, if so: a plan's approval, the
   * majordomo's own prompt, one the engine says is theirs (their own ask
   * rules, Linear and Harvest actions), or an agent they set to ask them.
   */
  onlyThePerson(p: OpenPermission): string | undefined {
    if (p.plan)
      return `${p.agentName} is asking to go ahead with its plan, and only the person can approve a plan`;
    const agent = this.deps.repos.agents.get(p.agentId);
    if (agent?.role === 'lead') return 'That prompt is your own, and only the person can answer it';
    if (p.personOnly) return `Only the person can answer ${p.agentName}'s ${p.tool}: ${p.personOnly}`;
    if (agent && agent.permissionMode !== 'auto') {
      return `${p.agentName} is set to ask the person (not auto mode), so only they answer its prompts`;
    }
    return undefined;
  }

  /** The person's message that never went, kept in the chat with the ask it answered (never saved before: nothing it settled to put back). */
  private unsent(agentId: string, h: { text: string; opts: SendOptions }, reason: string): void {
    this.addMessage(agentId, unsentNote(h.text, reason), h.opts);
  }

  /**
   * Messages in the chat never reached the agent: the person's become notes that
   * they never went, so nothing counts them as said, and the asks they had
   * settled open again.
   */
  private markUnsent(agentId: string, saved: ChatMessage[], reason: string): void {
    const { repos, hub } = this.deps;
    for (const msg of saved) {
      if (msg.body.type !== 'user' || msg.body.from) continue;
      const body = unsentNote(msg.body.text, reason);
      repos.messages.updateBody(msg.id, body);
      hub.publish({ type: 'message', message: { ...msg, role: roleForBody(body), body } });
      this.threads?.neverWent(msg.id);
    }
  }

  /**
   * App start: no session is live, so every agent is idle until its next
   * message. What the person wrote to one still queued never went (a quit marks
   * these itself; a crash can't).
   */
  recover(): void {
    const { agents, messages } = this.deps.repos;
    for (const agent of agents.list()) {
      if (agent.status !== 'queued') continue;
      const chat = messages.list(agent.id);
      // The app's notes can come between them, and don't mean it got them.
      const before = chat.findLastIndex((m) => m.body.type !== 'user' && m.body.type !== 'note');
      this.markUnsent(agent.id, chat.slice(before + 1), CLOSED_WHILE_QUEUED);
    }
    const lead = this.lead();
    const kept = (this.deps.repos.settings.get(QUEUED_KEY) as KeptQueued[] | undefined) ?? [];
    // One that can't be noted mustn't stop the app starting, nor be lost: what failed (the
    // database busy, say) needn't next time. Naming a thread or ask that's gone doesn't fail
    // it, as that's noted in no thread (addMessage); one that fails each time is tried, and
    // warned of, on each start. Each is noted whole or not at all, so trying again can't
    // note it twice.
    this.unnoted = lead
      ? kept.filter((k) => {
          try {
            this.deps.repos.db.transaction(() =>
              this.unsent(lead.id, { text: k.text, opts: k }, CLOSED_WHILE_QUEUED),
            )();
            return false;
          } catch (err) {
            console.warn('[estate] a message that never went couldn’t be noted:', err);
            return true;
          }
        })
      : kept;
    this.keepQueued();
    agents.resetStatuses();
  }

  /** Adds a note from the app to the agent's chat, linking to `linkAgentId` if given. */
  note(agentId: string, text: string, linkAgentId?: string): void {
    this.addMessage(
      agentId,
      linkAgentId ? { type: 'note', text, agentId: linkAgentId } : { type: 'note', text },
    );
  }

  list(): Agent[] {
    return this.deps.repos.agents.list();
  }

  messages(agentId: string): ChatMessage[] {
    return this.deps.repos.messages.list(agentId);
  }

  /**
   * Why `name` can't be a new agent's, or null. Names are never reused, so the
   * person and the majordomo can go by name alone: one an agent has ever had
   * (archived ones too, but not those of a removed room, which went with it),
   * the majordomo's, one being made, or one queued work will make
   * (`queuedId`: that queued work's own don't count).
   */
  nameTaken(name: string, opts: { queuedId?: string } = {}): string | null {
    const n = name.trim();
    if (!n) return 'An agent needs a name.';
    const why = this.takenNames(opts).get(nameKey(n));
    if (why === 'agent')
      return `An agent has already been called "${n}", and names are never reused: pick another.`;
    if (why === 'making') return `An agent called "${n}" is being made: pick another name.`;
    if (why === 'queued') return `Queued work will make an agent called "${n}": pick another name.`;
    return null;
  }

  /**
   * Starts filling every engine's standby names (NamePool), so they're ready
   * before they're needed; at once, even if a failed try is waiting to retry.
   */
  warmNames(): void {
    for (const engine of Object.keys(this.deps.engines) as EngineId[])
      this.namePool(engine).refillSoon({ now: true });
  }

  /** The standby names for an engine's kind of name, made on first use. */
  private namePool(engine: EngineId): NamePool {
    const style = nameStyle(engine);
    let pool = this.pools.get(style.key);
    if (!pool) {
      pool = new NamePool({
        repo: this.deps.repos.namePool,
        style,
        ...this.deps.names,
        taken: () => new Set(this.takenNames({}).keys()),
        log: (m) => console.warn(`[estate] ${m}`),
      });
      this.pools.set(style.key, pool);
    }
    return pool;
  }

  /**
   * A free name for a new agent of the engine: the app's own next, else one on
   * standby (`pool`: which, to give it back unused); none if both ran out.
   */
  private pickName(
    engine: EngineId,
    opts: { queuedId?: string },
  ): { name: string; pool?: NamePool } | undefined {
    const taken = this.takenNames(opts);
    const free = (n: string) => !taken.has(nameKey(n));
    const own = nameStyle(engine).list.find(free);
    if (own) return { name: own };
    const pool = this.namePool(engine);
    const name = pool.take(free);
    return name ? { name, pool } : undefined;
  }

  /**
   * Holds a free name for a new agent of the engine (pickName), waiting on a
   * model only when none is on standby; throws if none can be had. Held, no
   * one else gets it until it's released: create with it (which releases it),
   * or release it unused. A plan holds a name for each planner it may make
   * before asking either, so it never goes out to one for want of a name.
   */
  async holdName(engine: EngineId, opts: { queuedId?: string } = {}): Promise<HeldName> {
    let picked = this.pickName(engine, opts);
    if (!picked) {
      await this.namePool(engine)
        .whenAny()
        .catch((err: Error) => {
          throw new Error(noNameFree(err.message), { cause: err });
        });
      picked = this.pickName(engine, opts);
      if (!picked) throw new Error(noNameFree('none of those made up were free'));
    }
    return this.hold(picked.name, picked.pool);
  }

  /**
   * Marks a name as being given (takenNames), until released. Picked with no
   * await since its check, so a create alongside can't take it too. A standby
   * name released unused (no agent has it) goes back on standby.
   */
  private hold(name: string, pool?: NamePool): HeldName {
    const key = nameKey(name);
    this.naming.add(key);
    let held = true;
    return {
      name,
      release: () => {
        if (!held) return;
        held = false;
        this.naming.delete(key);
        if (pool && !this.nameTaken(name)) pool.giveBack(name);
      },
    };
  }

  /** Names (by nameKey) a new agent can't have, and why (see nameTaken). */
  private takenNames(opts: { queuedId?: string }): Map<string, 'agent' | 'making' | 'queued'> {
    const { repos } = this.deps;
    const taken = new Map<string, 'agent' | 'making' | 'queued'>();
    for (const q of repos.workQueue.list()) {
      if (q.id === opts.queuedId) continue;
      const n = q.args.tool === 'plan' ? '' : nameKey(q.args.name ?? '');
      if (n) taken.set(n, 'queued');
    }
    for (const n of this.naming) taken.set(n, 'making');
    taken.set(nameKey(MAJORDOMO_NAME), 'agent');
    for (const a of repos.agents.list({ includeArchived: true })) taken.set(nameKey(a.name), 'agent');
    return taken;
  }

  /**
   * Creates an agent; in a repo room it gets its own worktree and branch.
   * Without a name it gets the app's next free one (holdName), or `held`, one
   * held for it, which it releases either way. `queuedId`: the queued work
   * it's made for, whose name it may take.
   */
  async create(
    /** helperFor: a helper for that urgent issue (Agent.helperFor). */
    input: { roomId: string; name?: string; model?: string; engine?: EngineId; helperFor?: string },
    opts: { queuedId?: string; held?: HeldName } = {},
  ): Promise<Agent> {
    let held = opts.held;
    try {
      const engine = input.engine ?? 'claude';
      if (!this.deps.engines[engine]) throw new Error(`${engine} isn't available.`);
      const gone = () => new Error('That room no longer exists.');
      // Before picking too, so it doesn't wait on a model for nothing.
      if (!this.deps.rooms.get(input.roomId)) throw gone();
      const typed = input.name?.trim();
      if (!held && typed) {
        const taken = this.nameTaken(typed, opts);
        if (taken) throw new Error(taken);
        held = this.hold(typed);
      }
      held ??= await this.holdName(engine, opts);
      const { name } = held;
      // Again after any wait for a name.
      const room = this.deps.rooms.get(input.roomId);
      if (!room) throw gone();
      const worktree =
        room.kind === 'repo' && this.deps.worktreesDir
          ? await addWorktree({
              repo: room.path,
              root: this.deps.worktreesDir,
              roomId: room.id,
              agentName: name,
            })
          : null;
      const agent = this.deps.repos.agents.create({
        roomId: input.roomId,
        name,
        engine,
        model: input.model || null,
        permissionMode: this.deps.newAgentMode?.(),
        helperFor: input.helperFor,
      });
      if (worktree) this.deps.repos.agents.setWorktree(agent.id, worktree.path, worktree.branch);
      this.publishAgents();
      return this.requireAgent(agent.id);
    } finally {
      // Its name is the agent's now; if it wasn't made, a standby name goes back.
      held?.release();
    }
  }

  /**
   * Sends a message. Mid-turn it steers (the majordomo queues it instead, or
   * with `now` stops its reply and takes it next); otherwise it starts a turn,
   * or waits in the queue while the engine is at its cap. A queued message
   * from the person resolves once queued; one from the app or an agent once
   * delivered.
   */
  async send(agentId: string, text: string, opts: SendOptions = {}): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (
      agent.role === 'lead' &&
      (this.running.has(agentId) || this.held.length || this.freshening.has(agentId))
    ) {
      const done = new Promise<void>((resolve, reject) => {
        const dropped = (err: Error) => {
          opts.onDropped?.(err);
          reject(err);
        };
        const entry = { id: randomUUID(), text, opts, queuedAt: Date.now(), resolve, reject: dropped };
        // Sent now: first in line, and the reply under way stops for it. (Steering
        // it instead would leave the engine to decide whether it joins that reply
        // or starts the next, and the app couldn't tell which.)
        if (opts.now) {
          // Behind any other sent-now messages, so a quick second one doesn't jump the first.
          const after = this.held.findIndex((h) => !h.opts.now);
          this.held.splice(after < 0 ? this.held.length : after, 0, entry);
        } else this.held.push(entry);
      });
      this.publishQueue(agentId);
      if (opts.now) {
        if (this.running.has(agentId)) {
          // It's queued either way: a failed stop mustn't look like a failed send
          // (the person would send it again). The reply then just ends as usual.
          await this.interrupt(agentId).catch(() => undefined);
        } else this.releaseHeld(agentId);
      }
      if (!opts.from) {
        // The person's own message: it's queued, which is all they wait for.
        done.catch(() => undefined);
        return;
      }
      return done;
    }
    return this.deliver(agent, [{ text, opts }]);
  }

  /** What's waiting in the majordomo's queue, oldest first. */
  queued(agentId: string): QueuedMessage[] {
    if (this.deps.repos.agents.get(agentId)?.role !== 'lead') return [];
    return this.held.map((h) => {
      const inThread = !h.opts.from && h.opts.inThread && this.threadNow(h.opts.inThread);
      return {
        id: h.id,
        text: h.text,
        from: h.opts.from ?? null,
        ...(h.opts.fromAgentIds?.length ? { fromAgentIds: h.opts.fromAgentIds } : {}),
        ...(h.opts.fromRoomIds?.length ? { fromRoomIds: h.opts.fromRoomIds } : {}),
        ...(!h.opts.from && h.opts.answering ? { answering: h.opts.answering } : {}),
        // Under the id its thread has now, as it'll be saved in (addMessage): one merged meanwhile is that one's.
        ...(inThread ? { inThread } : {}),
        queuedAt: h.queuedAt,
      };
    });
  }

  /** When the person wrote each message that waited in the majordomo's queue and isn't in the chat yet. */
  unsavedSince(): number[] {
    return [...this.held.filter((h) => !h.opts.from), ...(this.releasing ? [this.releasing] : [])].map(
      (h) => h.queuedAt,
    );
  }

  /** The id a thread has now (one merged is the one it went into); undefined: it's gone. */
  private threadNow(threadId: string): string | undefined {
    return this.deps.repos.threads.get(threadId)?.id;
  }

  /**
   * A room went, and its crew thread and that thread's asks with it: the
   * person's words queued in them go to the majordomo in no thread, as words
   * written in its chat do, and aren't kept (nor saved, after a crash) naming them,
   * nor sent under a preface that does: it names the thread and ask (toMajordomo).
   * Not the one being sent (releasing): it's known by its options (released()),
   * and is saved in no thread anyway (addMessage), as recover() notes it.
   */
  private forgetGone(): void {
    const { asks } = this.deps.repos;
    let changed = false;
    for (const h of this.held) {
      if (h.opts.from) continue;
      // A copy: the sender's own options aren't the queue's to change.
      if (h.opts.inThread && !this.threadNow(h.opts.inThread)) {
        h.opts = { ...h.opts, inThread: undefined, preface: undefined };
        changed = true;
      }
      if (h.opts.answering && !asks.get(h.opts.answering)) {
        h.opts = { ...h.opts, answering: undefined, preface: undefined };
        changed = true;
      }
    }
    const lead = this.lead();
    if (changed && lead) this.publishQueue(lead.id);
  }

  /** A thread was merged into its issue's: the person's replies queued in it show in that one now. */
  threadMerged(): void {
    const lead = this.lead();
    if (lead && this.held.some((h) => !h.opts.from && h.opts.inThread)) this.publishQueue(lead.id);
  }

  /** Takes one of the person's queued messages back (to edit it, say). Returns its text. */
  unqueue(agentId: string, id: string): string {
    if (this.deps.repos.agents.get(agentId)?.role !== 'lead')
      throw new Error('Only the majordomo has a queue.');
    const i = this.held.findIndex((h) => h.id === id);
    const h = this.held[i];
    if (!h || h.opts.from) throw new Error('That message has already gone, or isn’t yours to take back.');
    this.held.splice(i, 1);
    h.reject(new TakenBack());
    this.publishQueue(agentId);
    return h.text;
  }

  private publishQueue(agentId: string): void {
    this.keepQueued();
    this.deps.hub.publish({ type: 'queue-changed', agentId, queued: this.queued(agentId) });
  }

  /** Keeps the person's messages not yet in the transcript (QUEUED_KEY). */
  private keepQueued(): void {
    const kept: KeptQueued[] = [
      ...this.held.filter((h) => !h.opts.from),
      ...(this.releasing ? [this.releasing] : []),
    ].map((h) => ({
      text: h.text,
      queuedAt: h.queuedAt,
      ...(h.opts.answering ? { answering: h.opts.answering } : {}),
      ...(h.opts.inThread ? { inThread: h.opts.inThread } : {}),
    }));
    this.saveQueued([...this.unnoted, ...kept]);
  }

  /** Written only when it changes: starting and stopping with nothing queued leaves settings as they were. */
  private saveQueued(kept: KeptQueued[]): void {
    const { settings } = this.deps.repos;
    if (JSON.stringify(settings.get(QUEUED_KEY) ?? []) !== JSON.stringify(kept))
      settings.set(QUEUED_KEY, kept);
  }

  /** Done with `releasing`: saved in the transcript, or failed. */
  private released(): void {
    this.releasing = null;
    this.keepQueued();
  }

  /** The app is shutting down: messages that fail now are sent again on the next start. */
  isClosing(): boolean {
    return this.closing;
  }

  /**
   * Sends messages as one turn (several only for the majordomo's held reports).
   * Each still goes in the transcript as its own message.
   */
  private async deliver(agent: Agent, messages: Array<{ text: string; opts: SendOptions }>): Promise<void> {
    const agentId = agent.id;
    const resetting = this.resets.get(agentId);
    if (resetting) {
      await resetting;
      agent = this.requireAgent(agentId);
    }
    // A worker's task comes alone, so its first message says which issue it's for.
    const newIssue = messages[0]?.opts.newIssue;
    if (newIssue && agent.role !== 'lead' && !this.isBusy(agentId)) {
      const reset = this.endSessionForIssue(agent, newIssue);
      this.resets.set(agentId, reset);
      try {
        await reset;
      } finally {
        if (this.resets.get(agentId) === reset) this.resets.delete(agentId);
      }
      agent = this.requireAgent(agentId);
    }
    const userMsg = ({ text, opts }: { text: string; opts: SendOptions }): MessageBody => ({
      type: 'user',
      text,
      ...(opts.from ? { from: opts.from } : {}),
      ...(opts.from && opts.fromAgentIds?.length ? { fromAgentIds: opts.fromAgentIds } : {}),
      ...(opts.from && opts.fromRoomIds?.length ? { fromRoomIds: opts.fromRoomIds } : {}),
      ...(opts.queuedAt ? { queuedAt: opts.queuedAt } : {}),
      ...(opts.quiet ? { quiet: true as const } : {}),
    });
    const save = () => {
      return messages.map((m) => {
        if (this.releasing?.opts === m.opts) this.released();
        return this.addMessage(agentId, userMsg(m), m.opts.from ? {} : m.opts);
      });
    };
    const texts = messages.map((m) => (m.opts.preface ? `${m.opts.preface}\n\n${m.text}` : m.text));
    if (this.inTerminal.has(agentId)) {
      throw new Error(`${agent.name} is open in the terminal. Close the terminal to chat here again.`);
    }
    const queued = this.queue.find((q) => q.agentId === agentId);
    if (queued) {
      queued.texts.push(...texts);
      queued.saved.push(...save());
      return;
    }
    if (
      agent.role !== 'lead' &&
      !this.running.has(agentId) &&
      this.runningCount(agent.engine) >= this.cap(agent.engine)
    ) {
      // Queued before it's saved: the agent counts as busy with it by the time anything hears of it.
      const entry = { agentId, texts, saved: [] as ChatMessage[] };
      this.queue.push(entry);
      entry.saved.push(...save());
      this.setStatus(agentId, 'queued');
      return;
    }
    // Take the slot before starting, so two quick sends can't both squeeze under the cap.
    const steering = this.running.has(agentId);
    const slot = this.takeSlot(agentId);
    let session: AgentSession;
    try {
      session = await this.ensureSession(agent);
    } catch (err) {
      if (!steering) this.turnDone(agentId, slot);
      throw err;
    }
    if (agent.role === 'lead' && !steering) await this.applyLeadConfig(agentId, session);
    // Saved first, so the chat shows it at once (and before anything said back).
    const saved = save();
    try {
      const text = texts.join(TOGETHER);
      if (!steering) await this.openTurn(agent, session, text);
      else {
        const opening = this.opening.get(agentId);
        if (opening) await opening;
        await session.send(text);
      }
    } catch (thrown) {
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      // It never went out: its turn isn't running, so it mustn't hold a slot.
      if (!steering) this.turnDone(agentId, slot);
      this.markUnsent(agentId, saved, `couldn't send it: ${err.message}`);
      throw Object.assign(err, { kept: true });
    }
    // Only once it went: what it raises (a decision, the person's next read) needs the agent to have it.
    // Sends resolve once the engine takes the text, so this still runs before the turn it starts ends.
    messages.forEach((m, i) => m.opts.onDeliver?.(saved[i]!));
  }

  /**
   * The person changed the majordomo's model or effort since its session
   * started: its next turn runs on the new ones. If the engine can't switch
   * mid-session, or fails to, the chat says so: a fresh session picks them up.
   */
  private async applyLeadConfig(agentId: string, session: AgentSession): Promise<void> {
    const live = this.live.get(agentId);
    const want = this.deps.leadConfig?.() ?? {};
    const key = JSON.stringify(want);
    if (!live || live.config === key) return;
    live.config = key;
    try {
      if (!session.configure) throw new Error("its engine can't switch mid-session");
      await session.configure(want);
    } catch (err) {
      this.note(
        agentId,
        `Couldn't switch to the model and effort in Settings (${(err as Error).message}): they apply from its next fresh session.`,
      );
    }
  }

  /**
   * Ends the agent's session (stopping it if it runs), so its next turn starts a
   * fresh one, with a recap of the chat so far, taken now: a task that waits for
   * a slot is in the chat by the time the session starts.
   */
  private async endSessionForIssue(agent: Agent, issue: string): Promise<void> {
    const recap = this.recap(
      agent.id,
      `This task is for ${issue}, another issue than your earlier session's, so it starts a fresh session. This is how the earlier one ended:`,
    );
    const live = this.live.get(agent.id);
    if (live) {
      const stopped = await this.stop(agent.id).then(
        () => true,
        () => false,
      );
      // A session that won't stop gets the task, rather than a second session beside it.
      if (!stopped) return;
      // Its end (status, turn bookkeeping) must be over before the new session's turn begins.
      await live.pumping;
    }
    if (agent.sessionId) this.deps.repos.agents.setSessionId(agent.id, null);
    // Replaces one left by a hand-off that never started, which named another issue.
    if (recap) this.recaps.set(agent.id, recap);
    else this.recaps.delete(agent.id);
  }

  /** Starts (or resumes) the agent's session without sending anything. */
  async resume(agentId: string): Promise<void> {
    await this.resets.get(agentId);
    await this.ensureSession(this.requireAgent(agentId));
  }

  async interrupt(agentId: string): Promise<void> {
    if (this.dequeue(agentId)) {
      this.addMessage(agentId, { type: 'turn_end', result: 'interrupted' });
      this.setStatus(agentId, 'idle');
      // Its turn never ran, but it's over: anything waiting on it (a delegation) must hear so.
      this.emitTurnEnd(agentId, 'interrupted');
      return;
    }
    const live = this.live.get(agentId);
    if (!live) return;
    const session = await live.session;
    // An interrupt, mid-turn or between turns, leaves background work running: it's stopped task by task.
    const waiting = this.isWaiting(agentId);
    await this.stopBackground(agentId);
    if (waiting && !this.running.has(agentId)) {
      // No turn to interrupt: its task (from the majordomo) ends here, as an interrupted turn would end it.
      this.emitTurnEnd(agentId, 'interrupted');
      return;
    }
    const opening = this.opening.get(agentId);
    if (opening) {
      // Its first message (and any lined up behind it) waits on a fetch: interrupted once they go.
      void opening.then(() => session.interrupt().then(() => this.cancelPermissions(agentId)));
      return;
    }
    // A turn is under way (one it started by itself as the work ended, perhaps).
    await session.interrupt();
    // An interrupt answers open permission prompts; don't leave their cards up
    // until a message sent meanwhile finishes.
    this.cancelPermissions(agentId);
  }

  /**
   * Stops the work it runs in the background, leaving any turn under way.
   * Returns what was stopped (descriptions); nothing if it ran none.
   */
  async stopBackground(agentId: string): Promise<string[]> {
    const tasks = this.backgroundTasks(agentId).map((t) => t.description);
    const live = this.live.get(agentId);
    if (!tasks.length || !live) return [];
    const stopping = (await live.session).stopBackground?.();
    // Before the work ends: what the agent does about its end follows the stop.
    if (stopping) callEach(this.stoppingListeners, agentId, stopping);
    await stopping;
    this.note(agentId, 'Stopped the work it ran in the background.');
    return tasks;
  }

  async stop(agentId: string): Promise<void> {
    if (this.dequeue(agentId)) {
      this.setStatus(agentId, 'idle');
      this.emitTurnEnd(agentId, 'interrupted');
    }
    const live = this.live.get(agentId);
    if (!live) return;
    // Stopping the session ends its background work, and with it the task that waited on it.
    if (this.isWaiting(agentId)) this.emitTurnEnd(agentId, 'interrupted');
    this.cancelPermissions(agentId);
    await (await live.session).stop();
  }

  /**
   * Changes how the agent asks before using tools, at once if it's running.
   * The live session switches first: if the engine refuses the mode, nothing is saved.
   */
  async setPermissionMode(agentId: string, mode: PermissionMode): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (READ_ONLY_ENGINES.has(agent.engine)) {
      throw new Error(`${agent.name} only reads, in one mode: its permission mode doesn't apply.`);
    }
    const live = this.live.get(agentId);
    if (live) await (await live.session).setPermissionMode(mode);
    this.deps.repos.agents.setPermissionMode(agentId, mode);
    this.publishAgents();
  }

  /** Files with uncommitted changes in the agent's worktrees, to ask before archiving. */
  async uncommitted(agentId: string): Promise<string[]> {
    return agentUncommitted(this.requireAgent(agentId));
  }

  /**
   * Stops the agent, removes its worktree (its branch is kept) and archives it.
   * Refuses if the worktree has uncommitted changes, unless told to discard them.
   */
  async archive(agentId: string, opts: { discardChanges?: boolean } = {}): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (agent.role === 'lead') throw new Error('The majordomo stays: it can’t be archived.');
    if (this.inTerminal.has(agentId)) throw new Error(`Close ${agent.name}'s terminal first.`);
    // Checking for changes while it still works could miss a file it writes as it stops.
    // (Being reset for a task on another issue counts: the task comes next.)
    if (this.isBusy(agentId) || this.resets.has(agentId)) {
      throw new Error(
        `${agent.name} is working. Wait for it to finish, or interrupt it, before archiving it.`,
      );
    }
    if (this.isWaiting(agentId)) throw new Error(this.waitingMessage(agent, 'archiving it'));
    if (!opts.discardChanges) {
      const files = await agentUncommitted(agent);
      if (files.length > 0) {
        throw new Error(
          `${agent.name} has uncommitted changes in ${files.length} file${files.length === 1 ? '' : 's'}.`,
        );
      }
    }
    // It may have been given work (by the majordomo) while that check ran.
    if (this.isBusy(agentId) || this.resets.has(agentId))
      throw new Error(`${agent.name} just started working. Try again when it's done.`);
    // From here no new worktrees are made for it, so none is left behind by work handed to it meanwhile.
    this.archiving.add(agentId);
    try {
      await this.stop(agentId);
      // Already being made (for a session that started before): wait, so they're removed below.
      await this.preparing.get(agentId)?.catch(() => undefined);
      // Its dev server, and anything else still running from the worktree, would keep it from going.
      await this.hooks?.releaseWorktree(agentId);
      const room = this.roomOf(agent);
      if (agent.worktreePath && room) await this.removeWorktree(room.path, agent.worktreePath);
      this.deps.repos.agents.setWorktree(agentId, null, agent.branch);
      // As now, not as read before stopping: a session starting meanwhile may have made some (prepareRepoWorktrees).
      for (const w of this.requireAgent(agentId).repoWorktrees) {
        // A repo gone from disk took its worktrees' git records with it, so git can't remove the
        // folder; it stays, with whatever is in it, for the person to keep or delete.
        if (isRepoRoot(w.repo)) await this.removeWorktree(w.repo, w.path);
        this.deps.repos.agents.removeRepoWorktree(agentId, w.repo);
      }
      this.deps.repos.agents.archive(agentId);
      this.repoNotes.delete(agentId);
    } finally {
      this.archiving.delete(agentId);
    }
    this.publishAgents();
  }

  /**
   * Stops every agent in a room, then deletes the room and its agents. Clean
   * worktrees are removed; any with uncommitted changes stay on disk. Stopping
   * can be undone (a session resumes on the next message) and must come first, as
   * a running session writes to what's deleted; removing a worktree can't, so it
   * waits until the database has let the room go.
   */
  async removeRoom(roomId: string): Promise<void> {
    const room = this.deps.rooms.get(roomId);
    const agents = this.deps.repos.agents.list({ includeArchived: true }).filter((a) => a.roomId === roomId);
    const inTerminal = agents.find((a) => this.inTerminal.has(a.id));
    if (inTerminal) throw new Error(`Close ${inTerminal.name}'s terminal first.`);
    // As with archive: no worktrees made for them while they go.
    for (const a of agents) this.archiving.add(a.id);
    try {
      await Promise.all(agents.map((a) => this.stop(a.id)));
      await Promise.all(agents.map((a) => this.preparing.get(a.id)?.catch(() => undefined)));
      await this.hooks?.roomRemoved(roomId);
      // Read again: a session starting meanwhile may have made worktrees (prepareRepoWorktrees).
      const stopped = agents.map((a) => this.deps.repos.agents.get(a.id) ?? a);
      const worktrees = stopped.flatMap((a) => [
        ...(a.worktreePath && room ? [{ repo: room.path, path: a.worktreePath }] : []),
        ...a.repoWorktrees,
      ]);
      this.deps.rooms.remove(roomId);
      this.forgetGone();
      this.threads?.roomRemoved();
      for (const w of worktrees) {
        const dirty = await uncommittedFiles(w.path).catch(() => ['?']);
        if (dirty.length === 0) await this.removeWorktree(w.repo, w.path).catch(() => undefined);
      }
    } finally {
      for (const a of agents) {
        this.archiving.delete(a.id);
        this.repoNotes.delete(a.id);
      }
    }
    this.publishAgents();
  }

  /**
   * Where an open permission request would act, for the prompt: the agent's
   * folder, and the file it names, with where that is (PermissionContext) and
   * whether it exists yet.
   */
  permissionContext(requestId: string): PermissionContext | null {
    const p = this.pending.get(requestId);
    const agent = p && this.deps.repos.agents.get(p.agentId);
    if (!p || !agent) return null;
    const cwd =
      agent.role === 'lead'
        ? (this.deps.leadDir ?? null)
        : (agent.worktreePath ?? this.roomOf(agent)?.path ?? null);
    const named = toolFile(p.input);
    if (!cwd || !named) return { cwd, file: null };
    const path = resolvePath(cwd, named);
    const inside = (dir: string) => {
      const rel = relative(dir, path);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? rel : null;
    };
    const exists = existsSync(path);
    // Named with the repo: a path within the repo alone would read the same as one in the person's checkout.
    for (const w of agent.repoWorktrees) {
      const rel = inside(w.path);
      if (rel !== null)
        return {
          cwd,
          file: {
            path,
            relative: rel,
            worktreeOf: repoLabel(
              agent.repoWorktrees.map((o) => o.repo),
              w.repo,
            ),
            exists,
          },
        };
    }
    // Often inside its folder too (a workspace folder holding the repos), so that alone wouldn't flag it.
    const repos = this.roomOf(agent)?.repos ?? [];
    const checkout = repos.find((r) => inside(r) !== null);
    return {
      cwd,
      file: {
        path,
        relative: inside(cwd),
        ...(checkout ? { checkoutOf: repoLabel(repos, checkout) } : {}),
        exists,
      },
    };
  }

  /** Open permission prompts, oldest first: all of them, or one agent's. */
  openPermissions(agentId?: string): OpenPermission[] {
    return [...this.pending.values()]
      .filter((p) => !agentId || p.agentId === agentId)
      .map(({ resolve: _resolve, ...p }) => ({
        ...p,
        agentName: this.deps.repos.agents.get(p.agentId)?.name ?? '(gone)',
      }));
  }

  respondPermission(requestId: string, decision: PermissionDecision): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error('That permission request is no longer open.');
    // Allowed bare, Claude Code would take its questions as answered with nothing.
    if (p.questions && decision.behavior === 'allow' && !hasAnswers(decision.updatedInput)) {
      throw new Error(`${p.tool} asks questions: answer them, or skip it.`);
    }
    this.pending.delete(requestId);
    p.resolve(decision);
    this.deps.hub.publish({
      type: 'permission-resolved',
      agentId: p.agentId,
      requestId,
      outcome: decision.behavior,
    });
  }

  /**
   * Hands the agent's session to the terminal: interrupts and closes the chat
   * session so two processes never drive one session. Returns where to run it.
   */
  async enterTerminal(
    agentId: string,
  ): Promise<{ agent: Agent; room: Room; cwd: string; addDirs: string[] }> {
    const agent = this.requireAgent(agentId);
    if (agent.role === 'lead') throw new Error('The majordomo’s tools only work in chat.');
    const room = this.roomOf(agent);
    if (!room) throw new Error('This agent’s room no longer exists.');
    if (this.queue.some((q) => q.agentId === agentId)) {
      throw new Error(`${agent.name} has a message waiting in the queue. Interrupt it first.`);
    }
    // The terminal runs its own process: the chat's background work would end unseen.
    if (this.isWaiting(agentId)) throw new Error(this.waitingMessage(agent, 'opening its terminal'));
    this.inTerminal.add(agentId);
    let worktrees: RepoWorktree[];
    try {
      await this.stop(agentId);
      worktrees = await this.prepareRepoWorktrees(agent);
    } catch (err) {
      // Not handed over after all: chat keeps it.
      this.inTerminal.delete(agentId);
      throw err;
    }
    return {
      agent: this.requireAgent(agentId),
      room,
      cwd: agent.worktreePath ?? room.path,
      addDirs: worktrees.map((w) => w.path),
    };
  }

  isInTerminal(agentId: string): boolean {
    return this.inTerminal.has(agentId);
  }

  /** The terminal closed: chat can resume the session on the next message. */
  leaveTerminal(agentId: string): void {
    this.inTerminal.delete(agentId);
    this.setStatus(agentId, 'idle');
  }

  /** Interrupts and closes every live session (app quit). */
  async shutdown(): Promise<void> {
    this.closing = true;
    for (const q of this.queue.splice(0)) this.markUnsent(q.agentId, q.saved, CLOSED_WHILE_QUEUED);
    for (const pool of this.pools.values()) pool.close();
    const lead = this.lead();
    for (const h of this.held.splice(0)) {
      // The person's words aren't lost: they stay in the chat, marked unsent.
      if (!h.opts.from && lead) this.unsent(lead.id, h, CLOSED_WHILE_QUEUED);
      h.reject(new Error('Two Maggots Estate is closing.'));
    }
    this.keepQueued();
    await Promise.all([...this.live.keys()].map((id) => this.stop(id).catch(() => undefined)));
    await Promise.allSettled([...this.pumps]);
  }

  /**
   * The majordomo's reply ended: the next held message starts its own. Reports
   * and the app's messages waiting together go as one turn, up to the next of
   * the person's: theirs always go alone and in order, so what each of their
   * messages answers (a plan's comparison, say) stays clear in the transcript.
   */
  private releaseHeld(agentId: string): void {
    if (this.running.has(agentId) || this.freshening.has(agentId)) return;
    if (this.deps.repos.agents.get(agentId)?.role !== 'lead') return;
    const [first] = this.held;
    if (!first) return;
    const fromPerson = !first.opts.from;
    const end = fromPerson ? 1 : this.held.findIndex((h) => !h.opts.from);
    const batch = this.held.splice(0, end < 0 ? this.held.length : end);
    // The person's queued message carries when they wrote it: a plan only counts as
    // chosen by a message written after its comparison was shown.
    const messages = batch.map((h) => ({
      text: h.text,
      opts: h.opts.from ? h.opts : { ...h.opts, queuedAt: h.queuedAt },
    }));
    // Before the queue says it's gone: it's still on its way.
    if (fromPerson) this.releasing = { text: first.text, opts: messages[0]!.opts, queuedAt: first.queuedAt };
    this.publishQueue(agentId);
    if (this.closing) {
      if (fromPerson) this.released();
      for (const h of batch) h.reject(new Error('Two Maggots Estate is closing.'));
      return this.releaseHeld(agentId);
    }
    let agent: Agent;
    try {
      agent = this.requireAgent(agentId);
    } catch (err) {
      if (fromPerson) this.released();
      for (const h of batch) h.reject(err as Error);
      return;
    }
    this.deliver(agent, messages).then(
      () => batch.forEach((h) => h.resolve()),
      (err: Error) => {
        if (this.releasing?.opts === messages[0]!.opts) this.released();
        // Unless it was saved before it failed: then deliver made that its note.
        if (fromPerson && !(err as { kept?: boolean }).kept)
          this.unsent(agentId, first, `couldn't send it: ${err.message}`);
        for (const h of batch) h.reject(err);
        // Its failure mustn't strand the ones after it.
        this.releaseHeld(agentId);
      },
    );
  }

  /** The engine's cap: turns it runs at once, and tasks the majordomo may have out on it. */
  cap(engine: EngineId): number {
    return Math.max(1, this.deps.cap?.(engine) ?? DEFAULT_ENGINE_CAP);
  }

  /** An engine's cap changed: if it went up, queued turns start now. Lowering it stops nothing. */
  capChanged(engine: EngineId): void {
    this.drain(engine);
  }

  /** Turns under way for an engine. The majordomo doesn't count: it only hands out work. */
  private runningCount(engine: EngineId): number {
    let n = 0;
    for (const id of this.running.keys()) {
      const a = this.deps.repos.agents.get(id);
      if (a?.engine === engine && a.role !== 'lead') n++;
    }
    return n;
  }

  /** Takes a stopped agent out of the queue, if it waits there: its turn never ran. */
  private dequeue(agentId: string): boolean {
    const i = this.queue.findIndex((q) => q.agentId === agentId);
    if (i < 0) return false;
    const [q] = this.queue.splice(i, 1);
    this.markUnsent(agentId, q!.saved, 'it was stopped before it went');
    return true;
  }

  /** A turn starts: it holds one of its engine's slots until turnDone. Returns the slot. */
  private takeSlot(agentId: string): symbol {
    const held = this.running.get(agentId);
    if (held) return held;
    const slot = Symbol();
    this.running.set(agentId, slot);
    // This turn hears about the background work that ended before it.
    this.ended.delete(agentId);
    return slot;
  }

  /**
   * A turn ended: free its slot and start the next queued agent of that engine.
   * `slot`: only if the turn still holds that one. Its session may have freed it
   * as it ended, and the agent's next turn have started.
   */
  private turnDone(agentId: string, slot?: symbol): boolean {
    if (slot && this.running.get(agentId) !== slot) return false;
    if (!this.running.delete(agentId)) return false;
    const engine = this.deps.repos.agents.get(agentId)?.engine;
    if (engine) this.drain(engine);
    // Every way a turn ends (or fails to start) comes through here, so nothing held is stranded.
    this.releaseHeld(agentId);
    return true;
  }

  private emitBackground(agentId: string): void {
    if (this.closing) return;
    callEach(this.backgroundListeners, agentId);
  }

  /** Its session ended: whatever it ran in the background ended with it. */
  private forgetBackground(agentId: string): void {
    const had = this.backgroundTasks(agentId).length > 0;
    this.waits.forget(agentId);
    if (!this.ended.delete(agentId) && !had) return;
    if (this.deps.repos.agents.get(agentId)?.status === 'waiting_background') this.setStatus(agentId, 'idle');
    this.emitBackground(agentId);
  }

  private emitTurnEnd(agentId: string, result: TurnResult): void {
    if (this.closing) return;
    callEach(this.turnListeners, agentId, result);
  }

  private drain(engine: EngineId): void {
    while (this.runningCount(engine) < this.cap(engine)) {
      const i = this.queue.findIndex((q) => this.deps.repos.agents.get(q.agentId)?.engine === engine);
      if (i < 0) return;
      const [next] = this.queue.splice(i, 1);
      if (!next) return;
      const agent = this.deps.repos.agents.get(next.agentId);
      if (!agent || agent.archivedAt) continue;
      const slot = this.takeSlot(agent.id);
      // Everything sent while it waited goes as one message; the transcript already has each.
      this.ensureSession(agent)
        .then((session) => this.openTurn(agent, session, next.texts.join('\n\n')))
        .catch((err: Error) => {
          this.markUnsent(agent.id, next.saved, `couldn't send it: ${err.message}`);
          this.addMessage(agent.id, { type: 'error', message: err.message });
          this.deps.hub.publish({
            type: 'agent-event',
            agentId: agent.id,
            event: { kind: 'error', message: err.message },
          });
          this.setStatus(agent.id, 'error');
          // The session may have freed the slot already; either way this turn is over.
          this.turnDone(agent.id, slot);
          this.emitTurnEnd(agent.id, 'error');
        });
    }
  }

  private setStatus(agentId: string, status: AgentStatus): void {
    this.deps.repos.agents.setStatus(agentId, status);
    this.deps.hub.publish({ type: 'agent-event', agentId, event: { kind: 'status', status } });
  }

  private requireAgent(agentId: string): Agent {
    const agent = this.deps.repos.agents.get(agentId);
    if (!agent || agent.archivedAt) throw new Error('That agent no longer exists.');
    return agent;
  }

  /**
   * Agents of read-only engines can't fetch: the app fetches the room's repos
   * before each of their turns (openTurn). Says what couldn't be fetched, for the chat
   * and the agent's message; '' when all went well.
   */
  private async fetchForTurn(agent: Agent): Promise<string> {
    const room = this.roomOf(agent);
    if (!room) return '';
    const repos = room.kind === 'repo' ? [room.path] : room.repos;
    const fetch = this.deps.fetchRepo ?? fetchRepo;
    const failed = (await Promise.all(repos.map(async (repo) => ({ repo, why: await fetch(repo) })))).filter(
      (f): f is { repo: string; why: string } => !!f.why,
    );
    return failed
      .map((f) => `Couldn't fetch ${f.repo} (${f.why}), so its remote branches are as last fetched.`)
      .join(' ');
  }

  /**
   * Sends a turn's first message, after the fetch a read-only agent's turn
   * starts with. Messages sent meanwhile steer that turn: they wait for it in
   * `opening`, so they can't reach the agent ahead of the message that starts it.
   */
  private openTurn(agent: Agent, session: AgentSession, text: string): Promise<void> {
    // Other agents' messages go straight out, with no wait to reorder them by.
    if (!READ_ONLY_ENGINES.has(agent.engine)) return session.send(text);
    const sent = (async () => {
      const unfetched = await this.fetchForTurn(agent);
      await session.send(text + this.unfetchedNote(agent.id, unfetched));
    })();
    const settled = sent.then(
      () => undefined,
      () => undefined,
    );
    this.opening.set(agent.id, settled);
    void settled.then(() => {
      if (this.opening.get(agent.id) === settled) this.opening.delete(agent.id);
    });
    return sent;
  }

  /** What the agent is told of a failed fetch, after its message. */
  private unfetchedNote(agentId: string, unfetched: string): string {
    if (!unfetched) return '';
    this.note(agentId, unfetched);
    return `\n\n(${unfetched})`;
  }

  private ensureSession(agent: Agent): Promise<AgentSession> {
    const existing = this.live.get(agent.id);
    if (existing) return existing.session;
    if (this.closing) return Promise.reject(new Error('Two Maggots Estate is closing.'));
    if (this.archiving.has(agent.id)) return Promise.reject(this.goingError(agent));

    const engine = this.deps.engines[agent.engine];
    if (!engine) return Promise.reject(new Error(`${agent.engine} isn't available yet.`));
    const login = this.deps.loginStatus(agent.engine);
    if (!login?.ok) {
      return Promise.reject(
        new Error(`${engine.displayName} isn't ready: ${login?.detail ?? 'login not checked yet.'}`),
      );
    }
    let cwd: string;
    let prompt: string;
    // A workspace agent's worktrees of attached repos: made (or tidied) just before it starts.
    let repoWorktrees: () => Promise<RepoWorktree[]> = async () => [];
    let appTools: AppTool[] | undefined;
    let shellGuard: ((command: string) => string | null) | undefined;
    let onStop: StartOptions['onStop'];
    let config: { model?: string; effort?: EffortLevel } = { model: agent.model ?? undefined };
    if (agent.role === 'lead') {
      if (!this.deps.leadDir) return Promise.reject(new Error('The majordomo has no folder to work in.'));
      mkdirSync(this.deps.leadDir, { recursive: true });
      cwd = this.deps.leadDir;
      prompt = MAJORDOMO_PROMPT;
      appTools = this.leadTools?.();
      // It has no dev_server of its own: what keeps running goes to a worker.
      shellGuard = leadRefusal;
      config = this.deps.leadConfig?.() ?? {};
      // Quitting ends the turn as it is.
      onStop = (lastText) => (this.closing ? undefined : this.leadStopCheck?.(lastText));
    } else {
      const room = this.roomOf(agent);
      if (!room) return Promise.reject(new Error('This agent’s room no longer exists.'));
      cwd = agent.worktreePath ?? room.path;
      const where = agent.branch ? ` on the git branch "${agent.branch}" (its own worktree)` : '';
      prompt = `You are "${agent.name}", one of several agents working in Two Maggots Estate, in the room "${room.name}"${where}. Tasks may come from the person or from the majordomo, which coordinates the agents. ${engine.capabilities.linear ? LINEAR_READS : LINEAR_CARRIED} ${NEEDS_ANSWER}`;
      if (READ_ONLY_ENGINES.has(agent.engine)) prompt += READ_ONLY_PROMPT;
      repoWorktrees = () => this.prepareRepoWorktrees(agent);
      // Engines without app tools have no dev_server to be sent to.
      if (this.hooks && engine.capabilities.mcpTools) {
        const extras = this.hooks.session(agent);
        appTools = extras.appTools;
        shellGuard = extras.shellGuard;
        prompt += extras.prompt;
      }
    }
    const recap = this.recaps.get(agent.id);
    this.recaps.delete(agent.id);
    // A fresh majordomo session starts from what's under way, not from the chat.
    if (!agent.sessionId)
      prompt += agent.role === 'lead' ? (this.leadBriefing?.() ?? '') : (recap ?? this.recap(agent.id));
    // If resuming fails, an engine that falls back to a fresh session adds this.
    const recapIfFresh = agent.sessionId ? this.recap(agent.id) || undefined : undefined;

    // Some engines take a while to connect before their session hands out events.
    this.setStatus(agent.id, 'starting');
    const start = async (): Promise<AgentSession> => {
      const worktrees = await repoWorktrees();
      return engine.start({
        agentId: agent.id,
        cwd,
        addDirs: worktrees.length ? worktrees.map((w) => w.path) : undefined,
        ...config,
        resumeSessionId: agent.sessionId ?? undefined,
        permissionMode: agent.permissionMode,
        // The room as now: prepareRepoWorktrees kept the worktrees against it.
        systemPromptAppend:
          prompt +
          (await repoWorktreesPrompt(
            worktrees,
            this.roomOf(agent) ?? { repos: [] },
            READ_ONLY_ENGINES.has(agent.engine),
          )),
        recapIfFresh,
        appTools,
        shellGuard,
        onStop,
        onLeftovers: (text) => this.hooks?.leftovers(agent.id, text),
        harvest: agent.role === 'lead',
        onPermission: (req) =>
          new Promise<PermissionDecision>((resolve) => {
            this.pending.set(req.requestId, { ...req, openedAt: Date.now(), resolve });
          }),
      });
    };
    const live: LiveAgent = {
      tools: new Map(),
      config: JSON.stringify(config),
      uncarded: new Set(appTools?.filter((t) => t.tellsPerson).map((t) => appToolName(t.name))),
      session: start(),
    };
    this.live.set(agent.id, live);
    live.session.then(
      (session) => {
        const pumping = this.pump(agent.id, live, session);
        live.pumping = pumping;
        this.pumps.add(pumping);
        void pumping.finally(() => this.pumps.delete(pumping));
      },
      () => {
        this.live.delete(agent.id);
        if (this.deps.repos.agents.get(agent.id)?.status === 'starting') this.setStatus(agent.id, 'idle');
        this.turnDone(agent.id);
      },
    );
    return live.session;
  }

  private async pump(agentId: string, live: LiveAgent, session: AgentSession): Promise<void> {
    try {
      for await (const event of session.events) this.handle(agentId, live, event);
    } catch (err) {
      this.handle(agentId, live, { kind: 'error', message: (err as Error).message });
    } finally {
      if (this.live.get(agentId) === live) this.live.delete(agentId);
      this.cancelPermissions(agentId);
      // Unless a new session has taken over already (its own list starts empty and fills in).
      if (!this.live.has(agentId)) this.forgetBackground(agentId);
      // The session ended mid-turn (it crashed, or was stopped): that turn is over too,
      // in the transcript as well (a plan's comparison counts as replied only once its turn ends).
      if (this.running.has(agentId)) this.addMessage(agentId, { type: 'turn_end', result: 'error' });
      if (this.turnDone(agentId)) this.emitTurnEnd(agentId, 'error');
      // Nor is it still working, whatever its last status said (the time kept per issue goes by it).
      const status = this.deps.repos.agents.get(agentId)?.status;
      if (status && BUSY.has(status)) this.setStatus(agentId, this.closing ? 'stopped' : 'error');
      if (!this.closing) this.hooks?.ended(agentId);
    }
  }

  private handle(agentId: string, live: LiveAgent, raw: AgentEvent): void {
    const { repos, hub } = this.deps;
    // Done with its turn, but not with the work it left running in the background.
    const event: AgentEvent =
      raw.kind === 'status' && raw.status === 'idle' && this.awaitedBackground(agentId).length
        ? { kind: 'status', status: 'waiting_background' }
        : raw;
    // Partial text goes no further (ME-218): the chat shows the reply whole, as its message,
    // and redrawing it at every few characters kept the window at a full CPU core.
    if (!(event.kind === 'assistant_text' && event.partial))
      hub.publish({ type: 'agent-event', agentId, event });
    switch (event.kind) {
      case 'session':
        repos.agents.setSessionId(agentId, event.sessionId);
        break;
      case 'status':
        repos.agents.setStatus(agentId, event.status);
        // A message sent mid-turn that the engine runs as a turn of its own, after
        // the last one ended: it's working again, so it holds a slot again.
        if (BUSY.has(event.status) && !this.running.has(agentId) && this.live.get(agentId) === live) {
          this.takeSlot(agentId);
        }
        break;
      case 'assistant_text':
        if (!event.partial) this.addMessage(agentId, { type: 'assistant', text: event.text });
        break;
      case 'tool_start': {
        // A card would hold the same text as the message the tool saved.
        const card = live.uncarded.has(event.tool)
          ? null
          : this.addMessage(agentId, {
              type: 'tool',
              toolUseId: event.toolUseId,
              tool: event.tool,
              input: event.input,
              startedAt: Date.now(),
            });
        if (card) live.tools.set(event.toolUseId, card);
        this.started.set(event.toolUseId, { agentId, card });
        const waiting = this.startWaiters.get(event.toolUseId);
        this.startWaiters.delete(event.toolUseId);
        for (const w of waiting ?? []) w(card);
        break;
      }
      case 'tool_end': {
        this.started.delete(event.toolUseId);
        const msg = live.tools.get(event.toolUseId);
        if (!msg || msg.body.type !== 'tool') break;
        live.tools.delete(event.toolUseId);
        const body: MessageBody = {
          ...msg.body,
          ok: event.ok,
          summary: event.summary,
          ...(event.blocked !== undefined ? { blocked: event.blocked } : {}),
          ...(event.about?.agentIds?.length ? { agentIds: event.about.agentIds } : {}),
          ...(event.about?.roomIds?.length ? { roomIds: event.about.roomIds } : {}),
          endedAt: Date.now(),
        };
        repos.messages.updateBody(msg.id, body);
        hub.publish({ type: 'message', message: { ...msg, body } });
        break;
      }
      case 'heads_up':
        if (repos.agents.get(agentId)?.role === 'lead') this.headsUp(agentId, event);
        break;
      case 'turn_end':
        // A call cut off with its turn gets no tool_end.
        for (const [id, s] of this.started) if (s.agentId === agentId) this.started.delete(id);
        // What still runs in the background as the turn ends, as the engine has it then.
        if (event.background) this.waits.update(agentId, event.background, false);
        this.cancelPermissions(agentId);
        this.addMessage(agentId, {
          type: 'turn_end',
          result: event.result,
          text: turnFailed(event.result) ? event.text : undefined,
        });
        this.turnDone(agentId);
        this.emitTurnEnd(agentId, event.result);
        // A failed turn's background work has nobody to report to: it stops with it.
        if (turnFailed(event.result) && this.backgroundTasks(agentId).length)
          void this.stopBackgroundAfterError(agentId, live);
        break;
      case 'error':
        this.addMessage(agentId, { type: 'error', message: event.message });
        if (!this.running.has(agentId) && !this.closing) {
          callEach(this.sessionErrorListeners, agentId, event.message);
        }
        break;
      case 'notice':
        this.note(agentId, event.text);
        break;
      case 'background': {
        this.waits.update(agentId, event.tasks, false);
        this.syncWaiting(agentId);
        callEach(this.waitListeners, agentId, [], this.now());
        this.emitBackground(agentId);
        break;
      }
      case 'holding':
        this.waits.update(agentId, event.commands, true);
        callEach(this.waitListeners, agentId, [], this.now());
        break;
      case 'background_done': {
        // A server stopping isn't work it waited on ending: nothing to pick up about. It stays
        // a server until it leaves the list (which comes after), so it's never awaited meanwhile.
        if (!this.isServer(agentId, event.taskId))
          this.ended.set(agentId, [...this.endedBackground(agentId), event.summary]);
        this.emitBackground(agentId);
        this.hooks?.ended(agentId);
        break;
      }
      case 'mode':
        repos.agents.setPermissionMode(agentId, event.mode);
        this.publishAgents();
        break;
      case 'tokens': {
        const engine = repos.agents.get(agentId)?.engine;
        if (engine) repos.tokenUse.record({ agentId, engine, at: Date.now(), ...event });
        break;
      }
      case 'usage': {
        const engine = repos.agents.get(agentId)?.engine;
        if (!engine) break;
        callEach(this.usageListeners, engine, event.usage);
        break;
      }
      case 'permission_request': {
        const open = this.openPermissions(agentId).find((p) => p.requestId === event.requestId);
        if (!open) break;
        callEach(this.promptListeners, open);
        break;
      }
      case 'permission_cancelled': {
        const p = this.pending.get(event.requestId);
        if (!p) break;
        this.pending.delete(event.requestId);
        p.resolve({ behavior: 'deny', message: 'Cancelled' });
        hub.publish({
          type: 'permission-resolved',
          agentId,
          requestId: event.requestId,
          outcome: 'cancelled',
        });
        break;
      }
    }
  }

  private async stopBackgroundAfterError(agentId: string, live: LiveAgent): Promise<void> {
    try {
      await live.session;
      if (this.live.get(agentId) !== live || this.running.has(agentId)) return;
      await this.stopBackground(agentId);
    } catch {
      // The session ended meanwhile: its background work ended with it.
    }
  }

  /**
   * The end of the agent's chat so far, for a session that starts fresh: added
   * to the prompt when the agent has no session but a chat (it was handed a new
   * issue, or an older version moved it and dropped its session), and handed to
   * engines that start fresh when resuming fails (`recapIfFresh`).
   */
  private recap(
    agentId: string,
    heading = "Your earlier conversation was in a session that can't be resumed here. This is how it ended:",
  ): string {
    const msgs = this.deps.repos.messages.list(agentId);
    if (!msgs.some((m) => m.body.type === 'assistant')) return '';
    const lines = chatEntries(msgs, {
      self: 'You',
      tools: 'none',
      roomName: (id) => this.deps.rooms.get(id)?.name,
      question: (m) => answeredQuestion(this.deps.repos, m.id),
    })
      .filter((e) => e.kind === 'said')
      .slice(-8)
      .map((e) => `${e.who}: ${clip(e.text, 1500)}`);
    return `\n\n${heading}\n\n${lines.join('\n\n')}`;
  }

  /**
   * The person's message, linked to the ask it answers (`answering`) or the
   * thread it was written in (`inThread`) before anything hears of it: the
   * time kept reads those links as it's published. The threads service tells
   * the window once it went (or never did: neverWent).
   */
  private addMessage(
    agentId: string,
    body: MessageBody,
    { answering, inThread }: Pick<SendOptions, 'answering' | 'inThread'> = {},
  ): ChatMessage {
    const { repos } = this.deps;
    const message = repos.messages.add(agentId, body);
    const link = { messageId: message.id, under: null, part: null };
    // Its ask or thread may have gone while it waited (its room removed): the words are
    // still saved, in no thread. A thread merged meanwhile is the one it went into.
    const threadId = inThread && this.threadNow(inThread);
    if (answering) {
      if (repos.asks.get(answering))
        repos.threadLinks.add({ ...link, role: 'answers', threadId: null, askId: answering });
    } else if (threadId) repos.threadLinks.add({ ...link, role: 'in', threadId, askId: null });
    this.deps.hub.publish({ type: 'message', message });
    if (
      (body.type === 'error' || body.type === 'assistant' || body.type === 'turn_end') &&
      this.deps.repos.agents.get(agentId)?.role === 'lead'
    )
      this.threads?.majordomoWrote();
    return message;
  }

  /**
   * Tells the person of a Linear or Harvest write the majordomo made without
   * asking (HEADS_UP), as a note: it's news, not a question, so it waits on
   * no one. It goes in the issue's thread when the issue has one.
   */
  private headsUp(agentId: string, event: Extract<AgentEvent, { kind: 'heads_up' }>): void {
    const h = headsUpFor(event);
    if (!h) return;
    const { repos } = this.deps;
    const issueId = h.issueId;
    const thread = issueId ? repos.threads.list().find((t) => sameIssue(t.issueId, issueId)) : undefined;
    // The issue's own link: what a write's result links to isn't documented.
    const link = issueId ? repos.issueTime.issue(issueId)?.url : undefined;
    this.addMessage(
      agentId,
      {
        type: 'note',
        text: `Heads-up: ${MAJORDOMO_NAME} ${h.what}.`,
        ...(link ? { link: { url: link, label: 'Open in Linear' } } : {}),
      },
      thread ? { inThread: thread.id } : {},
    );
  }

  private cancelPermissions(agentId: string): void {
    for (const [requestId, p] of this.pending) {
      if (p.agentId !== agentId) continue;
      this.pending.delete(requestId);
      p.resolve({ behavior: 'deny', message: 'Cancelled' });
      this.deps.hub.publish({ type: 'permission-resolved', agentId, requestId, outcome: 'cancelled' });
    }
  }

  private publishAgents(): void {
    this.deps.hub.publish({ type: 'agents-changed', agents: this.list() });
  }
}
