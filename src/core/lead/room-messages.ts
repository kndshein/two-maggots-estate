// The majordomo's latest message about each room (ME-122), worked out from its
// transcript as it stands, so nothing is stored and no tokens are spent. A turn
// is about the rooms its data names: reports from agents, and the rooms, agents,
// tasks and issues its app tools were called with. A reply that only names a
// room in its text isn't tied to it, and nor are the app's notes: they come
// between turns too, so would tie whatever turn came next.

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
  /** Rooms with an issue waiting on the person. */
  issuesWaiting: Set<string>;
  /** The majordomo's open Needs-you items. */
  open: Pick<NeedsYouItem, 'kind' | 'createdAt'>[];
}

interface Turn {
  rooms: Set<string>;
  /** Its last reply so far. */
  reply: ChatMessage | undefined;
  question: { message: ChatMessage; text: string } | undefined;
  start: number;
  /** Undefined: still under way. */
  end: number | undefined;
}

const APP_TOOL = `mcp__${APP_MCP_NAME}__`;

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
    turn ??= { rooms: new Set(), reply: undefined, question: undefined, start: m.createdAt, end: undefined };
    const b = m.body;
    if (b.type === 'user' && b.fromAgentIds) {
      for (const id of b.fromAgentIds) {
        const r = lookup.agentRoom(id);
        if (r) turn.rooms.add(r);
      }
    } else if (b.type === 'assistant' && b.text.trim()) {
      turn.reply = m;
    } else if (b.type === 'tool') {
      const name = appTool(b.tool);
      if (name === undefined) continue;
      for (const r of toolRooms(b.input, lookup)) turn.rooms.add(r);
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

/**
 * The turn an open item came from: the last to start before it. A question is
 * asked mid-turn; plans are offered as their turn ends, just before its
 * turn_end message is written, so possibly a few ms before that turn's end.
 */
function turnOf(turns: Turn[], createdAt: number): Turn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t && t.start <= createdAt) return t;
  }
  return undefined;
}

export function roomMessages(input: RoomMessageInput): RoomMessage[] {
  const turns = splitTurns(input.messages, input.lookup);
  const waiting = new Set(input.issuesWaiting);
  const asking = new Set<Turn>();
  for (const item of input.open) {
    if (item.kind !== 'plans' && item.kind !== 'question') continue;
    const t = turnOf(turns, item.createdAt);
    if (!t) continue;
    if (item.kind === 'question') asking.add(t);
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
 * issue's waiting, or the rooms and agents change. The transcript is read once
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
    const issuesWaiting = new Set<string>();
    for (const issue of repos.issueTime.openIssues()) {
      const r = issue.waitingSince !== null && lookup.issueRoom(issue.id);
      if (r) issuesWaiting.add(r);
    }
    return roomMessages({
      messages: [...this.transcript.values()],
      lookup,
      issuesWaiting,
      open: this.deps.open().filter((i) => i.agentId === lead.id && i.resolvedAt === null),
    });
  }
}
