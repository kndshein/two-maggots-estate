// The majordomo's latest message about each room (ME-122, ME-138): its latest
// message about the room (tell_papa saves each with the room's id), or a
// question it asked naming the room (ask_papa, in chats from before ME-224), whichever came last. Worked
// out from its transcript as it stands, so nothing more is stored and no
// tokens are spent. Whether a room waits on the person isn't worked out here:
// that's its threads' open asks.

import { APP_MCP_NAME } from '../engines/claude/engine';
import type { Agent, ChatMessage, RoomMessage } from '../../shared/models';
import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';

const ASK_PAPA = `mcp__${APP_MCP_NAME}__ask_papa`;

/** The rooms a message is about, and what it showed the person: none for anything else. */
function shown(m: ChatMessage): { rooms: string[]; text: string } | undefined {
  const b = m.body;
  if (b.type === 'assistant')
    return b.roomId && b.text.trim() ? { rooms: [b.roomId], text: b.text } : undefined;
  if (b.type !== 'tool' || b.tool !== ASK_PAPA || !b.roomIds?.length) return undefined;
  const q = b.input && typeof b.input === 'object' ? (b.input as { question?: unknown }).question : undefined;
  return typeof q === 'string' && q ? { rooms: b.roomIds, text: q } : undefined;
}

/** Each room's latest message among `messages` (the majordomo's transcript, oldest first), for rooms that exist. */
export function roomMessages(messages: ChatMessage[], rooms: ReadonlySet<string>): RoomMessage[] {
  const latest = new Map<string, RoomMessage>();
  for (const m of messages) {
    const s = shown(m);
    for (const roomId of s?.rooms ?? [])
      if (rooms.has(roomId))
        latest.set(roomId, { roomId, messageId: m.id, text: s!.text, createdAt: m.createdAt });
  }
  return [...latest.values()].sort((a, b) => a.roomId.localeCompare(b.roomId));
}

const REFRESH_MS = 100;

/**
 * Keeps the result for the window, worked out again (shortly after, so a burst
 * of changes counts once) when the majordomo's transcript, the rooms or the
 * agents change (a new majordomo means another transcript).
 * The transcript is read once and then kept up to date from the hub's message
 * events.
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
      } else if (e.type === 'rooms-changed' || e.type === 'agents-changed') {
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
    return roomMessages([...this.transcript.values()], new Set(repos.rooms.list().map((r) => r.id)));
  }
}
