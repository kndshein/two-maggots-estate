// Once per database (ME-138): before tell_papa, the majordomo wrote one reply
// for a turn, and a room's latest message was worked out from what the turn
// was about (ME-122). Where an older turn was about exactly one room, its last
// reply gets that room's id now, as tell_papa saves it, so the room keeps its
// latest message and the chat its label. A turn about several rooms was the
// ambiguous case: its reply stays without a room. Only adds the id: no text
// changes.
//
// A turn was about the rooms its data names: reports from agents, the app's
// messages about a room, and the rooms and agents its app tool calls acted on
// (but not an agent whose chat it only read), or for an issue alone, where it
// was handed out. Not the app's notes, which come between turns too.

import { APP_MCP_NAME } from '../engines/claude/engine';
import { runOnce, type Repos } from '../db';
import type { Agent, ChatMessage, MessageBody } from '../../shared/models';

/** Resolves the ids a tool call or report saved to a room id, as things stand now (undefined: it's gone). */
export interface RoomLookup {
  room(id: string): string | undefined;
  agentRoom(id: string): string | undefined;
  issueRoom(issueId: string): string | undefined;
}

interface Turn {
  rooms: Set<string>;
  /** Its last reply, if any. */
  reply: ChatMessage | undefined;
}

const APP_TOOL = `mcp__${APP_MCP_NAME}__`;

/** Tools that name an agent only to look at it. */
const LOOKING_ONLY = new Set(['read_chat']);

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v ? v : undefined;
}

function toolRooms(b: Extract<MessageBody, { type: 'tool' }>, lookup: RoomLookup): string[] {
  const found = [...(b.roomIds ?? []).map(lookup.room), ...(b.agentIds ?? []).map(lookup.agentRoom)];
  const i = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {};
  // Only a call about an issue alone (about_issue, issue_done) goes by where the issue was handed out.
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
    turn ??= { rooms: new Set(), reply: undefined };
    const b = m.body;
    if (b.type === 'user' && b.from) {
      const rooms = [
        ...(b.fromAgentIds ?? []).map(lookup.agentRoom),
        ...(b.fromRoomIds ?? []).map(lookup.room),
      ];
      for (const r of rooms) if (r) turn.rooms.add(r);
    } else if (b.type === 'assistant' && b.text.trim()) {
      turn.reply = m;
    } else if (b.type === 'tool' && b.tool.startsWith(APP_TOOL)) {
      if (!LOOKING_ONLY.has(b.tool.slice(APP_TOOL.length)))
        for (const r of toolRooms(b, lookup)) turn.rooms.add(r);
    } else if (b.type === 'turn_end') {
      turns.push(turn);
      turn = undefined;
    }
  }
  if (turn) turns.push(turn);
  return turns;
}

/** The replies to give a room, by message id: each turn's last reply, where the turn was about one room. */
export function backfillRooms(messages: ChatMessage[], lookup: RoomLookup): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of splitTurns(messages, lookup)) {
    const [only] = t.rooms;
    if (t.rooms.size !== 1 || !only || !t.reply) continue;
    if (t.reply.body.type === 'assistant' && !t.reply.body.roomId) out.set(t.reply.id, only);
  }
  return out;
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

/** Gives older replies their room, once per database. Returns how many it gave one (null: done before). */
export function backfillRoomMessages(repos: Repos): number | null {
  let n = 0;
  const ran = runOnce(repos.db, 'room-messages-backfill', () => {
    const lookup = repoLookup(repos);
    for (const lead of repos.agents.list({ includeArchived: true }).filter((a) => a.role === 'lead')) {
      const messages = repos.messages.list(lead.id);
      const byId = new Map(messages.map((m) => [m.id, m]));
      for (const [id, roomId] of backfillRooms(messages, lookup)) {
        const m = byId.get(id);
        if (m?.body.type !== 'assistant') continue;
        repos.messages.updateBody(id, { ...m.body, roomId });
        n++;
      }
    }
  });
  return ran ? n : null;
}
