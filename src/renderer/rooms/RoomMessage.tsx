// The majordomo's latest message about a room (ME-122): on the room's page, and
// as the room's label on the message in the majordomo's chat. Whether the room
// waits on the person is its open decisions and questions (waitsIn): a mark in
// the sidebar, a badge on its page, and a highlighted label on the message that
// asks.

import { Markdown } from '../chat/Markdown';
import { useAgents } from '../store/agents';
import { useWaitsIn } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';

const WAITING_TITLE = 'Something in this room waits on you';

/** Opens the majordomo's chat at the message. */
export function showInChat(messageId: string): void {
  const lead = useAgents.getState().agents.find((a) => a.role === 'lead');
  if (!lead) return;
  useAgents.getState().select(lead.id);
  useView.getState().setFocusMessage(messageId);
}

export function RoomWaitingMark({ roomId }: { roomId: string }) {
  if (!useWaitsIn(roomId)) return null;
  return (
    <span
      className="dot status-waiting_permission"
      role="img"
      aria-label={WAITING_TITLE}
      title={WAITING_TITLE}
    />
  );
}

export function LatestFromMajordomo({ roomId }: { roomId: string }) {
  const message = useRooms((s) => s.messages?.[roomId]);
  const waiting = useWaitsIn(roomId);
  if (!message) return null;
  return (
    <>
      <h3>From the majordomo {waiting && <span className="rp-count rp-waits">Waiting on you</span>}</h3>
      <div className="rp-latest">
        <div className="msg msg-assistant">
          <Markdown text={message.text} />
        </div>
        <div className="rp-latest-meta">
          <span>
            {new Date(message.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
          </span>
          <button className="link" onClick={() => showInChat(message.messageId)}>
            Show in the majordomo’s chat
          </button>
        </div>
      </div>
    </>
  );
}

/**
 * On a message in the majordomo's chat: the rooms it's the latest about, and
 * those it asks an open decision for (`asks`, null for one about no room),
 * highlighted. Each room's opens its page.
 */
export function RoomChips({ latest = [], asks = [] }: { latest?: string[]; asks?: Array<string | null> }) {
  const rooms = useRooms((s) => s.rooms);
  const showRoom = useView((s) => s.showRoom);
  const ids = [...new Set([...latest, ...asks.filter((a): a is string => a !== null)])];
  return (
    <div className="room-chips">
      {asks.includes(null) && (
        <span className="room-chip waiting" title="This message waits on your decision">
          Waiting on you
        </span>
      )}
      {ids.map((id) => {
        const room = rooms.find((r) => r.id === id);
        if (!room) return null;
        const waiting = asks.includes(id);
        const what = [
          ...(latest.includes(id) ? [`The latest about ${room.name}`] : []),
          ...(waiting ? [`${latest.includes(id) ? 'w' : `${room.name} w`}aits on your decision here`] : []),
        ].join(', ');
        return (
          <button
            key={id}
            className={`room-chip ${waiting ? 'waiting' : ''}`}
            title={`${what}. Open its page`}
            onClick={() => showRoom(id)}
          >
            {room.name}
          </button>
        );
      })}
    </div>
  );
}
