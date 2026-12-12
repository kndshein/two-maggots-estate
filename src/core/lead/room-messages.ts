// The majordomo's latest message about each room (ME-122), worked out from its
// transcript as it stands, so nothing is stored and no tokens are spent. A turn
// is about the rooms its data names: reports from agents, the app's messages
// about a room (queued work that could start, say), and the rooms and
// agents its app tool calls acted on, by the ids saved with each call (but not
// an agent whose chat it only read), or for an issue alone, where it was handed
// out. A reply that only names a room in its text isn't tied to it,
// and nor are the app's notes: they come between turns too, so would tie
// whatever turn came next. Whether a room waits on the person isn't worked
// out here: that's its open decisions (Needs-you).

import { APP_MCP_NAME } from '../engines/claude/engine';
import type { Agent, ChatMessage, RoomMessage } from '../../shared/models';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';

/** Resolves the ids a tool call or report saved to a room id, as things stand now (undefined: it's gone). */
export interface RoomLookup {
  room(id: string): string | undefined;
  agentRoom(id: string): string | undefined;
  issueRoom(issueId: string): string | undefined;
}

export interface RoomMessageInput {
  /** The majordomo's transcript, oldest first. */
  messages: ChatMessage[];
  lookup: RoomLookup;
}

interface Turn {
  rooms: Set<string>;
  /** What it last showed the person so far: a reply, or an ask_papa question. */
  shown: { message: ChatMessage; text: string } | undefined;
}

const APP_TOOL = `mcp__${APP_MCP_NAME}__`;

/**
 * Tools that name an agent only to look at it: reading its chat isn't news
 * about its room, so the reply isn't the room's latest message.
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

function toolRooms(b: Extract<ChatMessage['body'], { type: 'tool' }>, lookup: RoomLookup): string[] {
  const found = [...(b.roomIds ?? []).map(lookup.room), ...(b.agentIds ?? []).map(lookup.agentRoom)];
  const i = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {};
  // Only a call about an issue alone (about_issue, issue_done) goes by where the issue was handed out:
  // one naming a room, agent or task saved what it acted on, if anything.
  const alone = !b.roomIds && !b.agentIds && !str(i, 'room') && !str(i, 'agent') && !str(i, 'delegationId');
  const issueId =
    str(i, 'issueId') ??
    (typeof i.issue === 'object' && i.issue ? str(i.issue as Record<string, unknown>, 'id') : undefined);
  if (alone && issueId) found.push(lookup.issueRoom(issueId));
  return found.filter((r): r is string => !!r);
}

function splitTurns(messages: ChatMessage[], lookup: RoomLookup): Turn[] {
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const m of messages) {
    turn ??= { rooms: new Set(), shown: undefined };
    const b = m.body;
    if (b.type === 'user' && b.from) {
      const rooms = [
        ...(b.fromAgentIds ?? []).map(lookup.agentRoom),
        ...(b.fromRoomIds ?? []).map(lookup.room),
      ];
      for (const r of rooms) if (r) turn.rooms.add(r);
    } else if (b.type === 'assistant' && b.text.trim()) {
      turn.shown = { message: m, text: b.text };
    } else if (b.type === 'tool') {
      const name = appTool(b.tool);
      if (name === undefined) continue;
      if (!LOOKING_ONLY.has(name)) for (const r of toolRooms(b, lookup)) turn.rooms.add(r);
      // While it waits for the answer, the question is the last thing it showed.
      const q =
        name === 'ask_papa' && b.input && typeof b.input === 'object'
          ? str(b.input as Record<string, unknown>, 'question')
          : undefined;
      if (q) turn.shown = { message: m, text: q };
    } else if (b.type === 'turn_end') {
      turns.push(turn);
      turn = undefined;
    }
  }
  if (turn) turns.push(turn);
  return turns;
}

export function roomMessages(input: RoomMessageInput): RoomMessage[] {
  const latest = new Map<string, RoomMessage>();
  for (const t of splitTurns(input.messages, input.lookup)) {
    if (!t.shown) continue;
    const { message, text } = t.shown;
    for (const roomId of t.rooms)
      latest.set(roomId, { roomId, messageId: message.id, text, createdAt: message.createdAt });
  }
  return [...latest.values()].sort((a, b) => a.roomId.localeCompare(b.roomId));
}

export function repoLookup(repos: Repos): RoomLookup {
  const rooms = new Set(repos.rooms.list().map((r) => r.id));
  // Archived agents still count: the call was about their room.
  const all = repos.agents.list({ includeArchived: true }).filter((a) => a.role !== 'lead');
  const roomOf = (a: Agent | undefined) => (a?.roomId && rooms.has(a.roomId) ? a.roomId : undefined);
  let issueRooms: Map<string, string> | undefined;
  return {
    room: (id) => (rooms.has(id) ? id : undefined),
    agentRoom: (id) => roomOf(all.find((a) => a.id === id)),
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
 * of changes counts once) when the majordomo's transcript, the rooms and
 * agents, or where issues are in flight change. The transcript is read once and then kept up to date from
 * the hub's message events.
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
    },
  ) {
    this.unsubscribe = deps.hub.subscribe((e) => {
      if (e.type === 'message') {
        if (!this.transcript || e.message.agentId !== this.leadId) return;
        this.transcript.set(e.message.id, e.message);
        this.soon();
      } else if (
        e.type === 'rooms-changed' ||
        e.type === 'agents-changed' ||
        // A hand-out changes where an issue is: see issueRoom.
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
    return roomMessages({ messages: [...this.transcript.values()], lookup: repoLookup(repos) });
  }
}
