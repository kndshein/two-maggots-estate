// The majordomo's latest message about a room (ME-122): on the room's page, as
// a mark in the sidebar while it waits on the person, and as the room's label on
// the message in the majordomo's chat.

import { Markdown } from '../chat/Markdown';
import { useAgents } from '../store/agents';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';

const WAITING_TITLE = 'The majordomo’s latest message about this room waits on you';

/** Opens the majordomo's chat at the message. */
export function showInChat(messageId: string): void {
  const lead = useAgents.getState().agents.find((a) => a.role === 'lead');
  if (!lead) return;
  useAgents.getState().select(lead.id);
  useView.getState().setFocusMessage(messageId);
}

export function RoomWaitingMark({ roomId }: { roomId: string }) {
  const waiting = useRooms((s) => Boolean(s.messages?.[roomId]?.waiting));
  if (!waiting) return null;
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
  if (!message) return null;
  return (
    <>
      <h3>
        From the majordomo {message.waiting && <span className="rp-count rp-waits">Waiting on you</span>}
      </h3>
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

/** The rooms a message in the majordomo's chat is the latest about, each opening its page. */
export function RoomChips({ roomIds }: { roomIds: string[] }) {
  const rooms = useRooms((s) => s.rooms);
  const messages = useRooms((s) => s.messages);
  const showRoom = useView((s) => s.showRoom);
  return (
    <div className="room-chips">
      {roomIds.map((id) => {
        const room = rooms.find((r) => r.id === id);
        if (!room) return null;
        const waiting = messages?.[id]?.waiting;
        return (
          <button
            key={id}
            className={`room-chip ${waiting ? 'waiting' : ''}`}
            title={`The latest about ${room.name}${waiting ? ', waiting on you' : ''}. Open its page`}
            onClick={() => showRoom(id)}
          >
            {room.name}
          </button>
        );
      })}
    </div>
  );
}
