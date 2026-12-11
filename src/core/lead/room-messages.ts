// The majordomo's latest message about each room (ME-122), worked out from its
// transcript as it stands, so nothing is stored and no tokens are spent. A turn
// is about the rooms its data names: reports from agents, and the rooms, agents,
// tasks and issues its app tools were called with (but not an agent whose chat
// it only read). A reply that only names a room in its text isn't tied to it,
// and nor are the app's notes: they come between turns too, so would tie
// whatever turn came next.

import { APP_MCP_NAME } from '../engines/claude/engine';
import type { Agent, ChatMessage, NeedsYouItem, RoomMessage } from '../../shared/models';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';

/** Resolves what a tool call or report names to a room id, as things stand now. */
export interface RoomLookup {
  room(ref: string): string | undefined;
  agentRoom(ref: string): string | undefined;
  delegationRoom(id: string): string | undefined;
  issueRoom(issueId: string): string | undefined;
}

export interface RoomMessageInput {
  /** The majordomo's transcript, oldest first. */
  messages: ChatMessage[];
  lookup: RoomLookup;
  /**
   * When each room started waiting on the person: an issue of its reported to
   * the majordomo, or plans with no issue reported, not yet worked on. A reply
   * of theirs about the room since answers it.
   */
  asks: Array<{ roomId: string; at: number }>;
  /** When the majordomo's open questions to the person were asked. */
  questions: number[];
}

interface Turn {
  rooms: Set<string>;
  /** Its last reply so far. */
  reply: ChatMessage | undefined;
  question: { message: ChatMessage; text: string } | undefined;
  /** When the person wrote their messages in it (before it waited in the queue, if it did). */
  person: number[];
  start: number;
  /** Undefined: still under way. */
  end: number | undefined;
  /** It read an agent's chat (LOOKING_ONLY): it was about that, not the last message shown. */
  looked: boolean;
}

const APP_TOOL = `mcp__${APP_MCP_NAME}__`;

/**
 * Tools that name an agent only to look at it: reading its chat isn't news
 * about its room, so the reply isn't the room's latest message, and the
 * person's message that led to it answers no room's wait.
 */
const LOOKING_ONLY = new Set(['read_chat']);

/** The app's own tool, without the prefix the SDK names it with; others' (Linear's, say) aren't read. */
function appTool(tool: string): string | undefined {
  return tool.startsWith(APP_TOOL) ? tool.slice(APP_TOOL.length) : undefined;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v ? v : undefined;
}

function toolRooms(input: unknown, lookup: RoomLookup): string[] {
  if (!input || typeof input !== 'object') return [];
  const i = input as Record<string, unknown>;
  const found: Array<string | undefined> = [];
  const room = str(i, 'room');
  const agent = str(i, 'agent');
  const delegationId = str(i, 'delegationId');
  const issueId =
    str(i, 'issueId') ??
    (typeof i.issue === 'object' && i.issue ? str(i.issue as Record<string, unknown>, 'id') : undefined);
  if (room) found.push(lookup.room(room));
  if (agent) found.push(lookup.agentRoom(agent));
  if (delegationId) found.push(lookup.delegationRoom(delegationId));
  // A new agent in a room is named by the room; an issue alone (about_issue, issue_done) by where it was handed out.
  if (issueId && !room && !agent && !delegationId) found.push(lookup.issueRoom(issueId));
  return found.filter((r): r is string => !!r);
}

function splitTurns(messages: ChatMessage[], lookup: RoomLookup): Turn[] {
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const m of messages) {
    turn ??= {
      rooms: new Set(),
      reply: undefined,
      question: undefined,
      person: [],
      start: m.createdAt,
      end: undefined,
      looked: false,
    };
    const b = m.body;
    if (b.type === 'user' && !b.from) {
      turn.person.push(b.queuedAt ?? m.createdAt);
    } else if (b.type === 'user' && b.fromAgentIds) {
      for (const id of b.fromAgentIds) {
        const r = lookup.agentRoom(id);
        if (r) turn.rooms.add(r);
      }
    } else if (b.type === 'assistant' && b.text.trim()) {
      turn.reply = m;
    } else if (b.type === 'tool') {
      const name = appTool(b.tool);
      if (name === undefined) continue;
      if (LOOKING_ONLY.has(name)) turn.looked = true;
      else for (const r of toolRooms(b.input, lookup)) turn.rooms.add(r);
      const q =
        name === 'ask_papa' && b.input && typeof b.input === 'object'
          ? str(b.input as Record<string, unknown>, 'question')
          : undefined;
      if (q) turn.question = { message: m, text: q };
    } else if (b.type === 'turn_end') {
      turn.end = m.createdAt;
      turns.push(turn);
      turn = undefined;
    }
  }
  if (turn) turns.push(turn);
  return turns;
}

/** The turn a question came from: the last to start before it was asked (mid-turn). */
function turnOf(turns: Turn[], createdAt: number): Turn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t && t.start <= createdAt) return t;
  }
  return undefined;
}

/**
 * When the person last replied about each room: the rooms the turn their reply
 * led to is about or, once it has ended about none (a reply like "ok thanks",
 * which the majordomo needn't answer with a tool, nor read a chat for), those
 * of the last message it showed before they wrote it. One written while a
 * report waited in the queue doesn't answer what that report brought.
 */
function lastAnswers(turns: Turn[]): Map<string, number> {
  const answered = new Map<string, number>();
  const shown = turns.flatMap((t) => {
    const at = Math.max(t.reply?.createdAt ?? -Infinity, t.question?.message.createdAt ?? -Infinity);
    return at > -Infinity ? [{ at, rooms: t.rooms }] : [];
  });
  for (const t of turns) {
    for (const at of t.person) {
      const before = shown.findLast((s) => s.at < at);
      const rooms = t.rooms.size || t.end === undefined || t.looked ? t.rooms : (before?.rooms ?? []);
      for (const r of rooms) answered.set(r, Math.max(answered.get(r) ?? 0, at));
    }
  }
  return answered;
}

export function roomMessages(input: RoomMessageInput): RoomMessage[] {
  const turns = splitTurns(input.messages, input.lookup);
  const answered = lastAnswers(turns);
  const waiting = new Set(
    input.asks.filter((a) => a.at > (answered.get(a.roomId) ?? -Infinity)).map((a) => a.roomId),
  );
  // An open question waits until it is answered, whatever else is said meanwhile.
  const asking = new Set<Turn>();
  for (const at of input.questions) {
    const t = turnOf(turns, at);
    if (!t) continue;
    asking.add(t);
    for (const r of t.rooms) waiting.add(r);
  }
  const latest = new Map<string, RoomMessage>();
  for (const t of turns) {
    // A question still open is what the turn waits on; once answered, its reply is what counts.
    const shown =
      asking.has(t) && t.question ? t.question : t.reply && { message: t.reply, text: bodyText(t.reply) };
    if (!shown) continue;
    for (const roomId of t.rooms) {
      latest.set(roomId, {
        roomId,
        messageId: shown.message.id,
        text: shown.text,
        createdAt: shown.message.createdAt,
        waiting: false,
      });
    }
  }
  return [...latest.values()]
    .map((m) => ({ ...m, waiting: waiting.has(m.roomId) }))
    .sort((a, b) => a.roomId.localeCompare(b.roomId));
}

function bodyText(m: ChatMessage): string {
  return m.body.type === 'assistant' ? m.body.text : '';
}

/** Looks names up the way the majordomo's tools do: by id, or by a name only one has. */
function byRef<T extends { id: string; name: string }>(items: T[], ref: string): T | undefined {
  const byId = items.find((x) => x.id === ref);
  if (byId) return byId;
  const named = items.filter((x) => x.name.toLowerCase() === ref.trim().toLowerCase());
  return named.length === 1 ? named[0] : undefined;
}

export function repoLookup(repos: Repos): RoomLookup {
  const rooms = repos.rooms.list();
  const all = repos.agents.list({ includeArchived: true }).filter((a) => a.role !== 'lead');
  const live = all.filter((a) => !a.archivedAt);
  const roomOf = (a: Agent | undefined) =>
    a?.roomId && rooms.some((r) => r.id === a.roomId) ? a.roomId : undefined;
  let issueRooms: Map<string, string> | undefined;
  return {
    room: (ref) => byRef(rooms, ref)?.id,
    // Agents the tools could name then may be archived now: those still count.
    agentRoom: (ref) => roomOf(byRef(live, ref) ?? byRef(all, ref)),
    delegationRoom: (id) => roomOf(all.find((a) => a.id === repos.delegations.get(id)?.workerAgentId)),
    issueRoom: (issueId) => {
      if (!issueRooms) {
        issueRooms = new Map();
        // Newest first: the room its latest hand-out went to.
        for (const d of repos.delegations.list({})) {
          const r =
            d.issue && !issueRooms.has(d.issue.id) && roomOf(all.find((a) => a.id === d.workerAgentId));
          if (d.issue && r) issueRooms.set(d.issue.id, r);
        }
      }
      return issueRooms.get(issueId);
    },
  };
}

const REFRESH_MS = 100;

/**
 * Keeps the result for the window, worked out again (shortly after, so a burst
 * of changes counts once) when the majordomo's transcript, its open items, an
 * issue's waiting, or the rooms and agents change. A task's report time has no
 * event of its own; it's written as its report reaches the majordomo, so the
 * majordomo's next message picks it up. The transcript is read once
 * and then kept up to date from the hub's message events.
 */
export class RoomMessages {
  private transcript: Map<string, ChatMessage> | undefined;
  private leadId: string | undefined;
  private current: RoomMessage[] | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly deps: {
      repos: Repos;
      hub: EventHub;
      lead: () => Agent | undefined;
      open: () => NeedsYouItem[];
    },
  ) {
    this.unsubscribe = deps.hub.subscribe((e) => {
      if (e.type === 'message') {
        if (!this.transcript || e.message.agentId !== this.leadId) return;
        this.transcript.set(e.message.id, e.message);
        this.soon();
      } else if (
        e.type === 'needs-you-changed' ||
        e.type === 'time-changed' ||
        e.type === 'rooms-changed' ||
        e.type === 'agents-changed' ||
        e.type === 'room-load-changed'
      ) {
        this.soon();
      }
    });
  }

  list(): RoomMessage[] {
    this.current ??= this.compute();
    return this.current;
  }

  close(): void {
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
  }

  private soon(): void {
    if (this.timer || this.current === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const next = this.compute();
      if (JSON.stringify(next) === JSON.stringify(this.current)) return;
      this.current = next;
      this.deps.hub.publish({ type: 'room-messages-changed', messages: next });
    }, REFRESH_MS);
  }

  private compute(): RoomMessage[] {
    const { repos } = this.deps;
    const lead = this.deps.lead();
    if (!lead) return [];
    if (!this.transcript || this.leadId !== lead.id) {
      this.leadId = lead.id;
      this.transcript = new Map(repos.messages.list(lead.id).map((m) => [m.id, m]));
    }
    const lookup = repoLookup(repos);
    const asks: RoomMessageInput['asks'] = [];
    for (const issue of repos.issueTime.openIssues()) {
      if (issue.waitingSince === null) continue;
      const roomId = lookup.issueRoom(issue.id);
      if (roomId) asks.push({ roomId, at: issue.waitingSince });
    }
    // Plans for an issue wait through the issue; plans with none have only their report to go by.
    for (const f of repos.delegations.issuesInFlight()) {
      if (f.issue || f.worked) continue;
      const d = repos.delegations.get(f.delegationId);
      if (d?.phase === 'plan' && d.reportedAt !== null) asks.push({ roomId: f.roomId, at: d.reportedAt });
    }
    return roomMessages({
      messages: [...this.transcript.values()],
      lookup,
      asks,
      questions: this.deps
        .open()
        .filter((i) => i.agentId === lead.id && i.kind === 'question' && i.resolvedAt === null)
        .map((i) => i.createdAt),
    });
  }
}
