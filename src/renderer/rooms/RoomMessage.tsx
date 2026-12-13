// The majordomo's latest message about a room (ME-122): on the room's page, and
// as the room's label on the message in the majordomo's chat. Whether the room
// waits on the person is its open questions and unanswered decisions (waitsOnPerson):
// its card turns honey in the sidebar, a badge on its page, and a mark on the message that asks.

import { Markdown } from '../chat/Markdown';
import { useAgents } from '../store/agents';
import type { ReactNode } from 'react';
import { useWaitsIn } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';
import { useLinearName } from '../store/linear-names';
import type { Room } from '../../shared/models';

/** Opens the majordomo's chat at the message. */
export function showInChat(messageId: string): void {
  const lead = useAgents.getState().agents.find((a) => a.role === 'lead');
  if (!lead) return;
  useAgents.getState().select(lead.id);
  useView.getState().setFocusMessage(messageId);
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
 * On a message in the majordomo's chat: the room it's about (`room`, tell_papa's),
 * the rooms it's the latest about, and those it asks an open decision for (`asks`,
 * null for one about no room), highlighted. Each room's opens its page.
 */
export function RoomChips({
  room: about,
  latest = [],
  asks = [],
  sender,
}: {
  room?: string;
  latest?: string[];
  asks?: Array<string | null>;
  /** Who sent it, after the tabs. */
  sender?: ReactNode;
}) {
  const rooms = useRooms((s) => s.rooms);
  const showRoom = useView((s) => s.showRoom);
  const ids = [
    ...new Set([...(about ? [about] : []), ...latest, ...asks.filter((a): a is string => a !== null)]),
  ];
  // "Waiting on you" isn't a name, so it isn't a tab but a status mark after them.
  return (
    <div className="room-chips">
      {ids.map((id) => {
        const room = rooms.find((r) => r.id === id);
        if (!room) return null;
        const what = [
          latest.includes(id) ? `The latest about ${room.name}` : `About ${room.name}`,
          ...(asks.includes(id) ? ['waits on your decision here'] : []),
        ].join(', ');
        return <RoomTab key={id} room={room} title={`${what}. Open its page`} onClick={() => showRoom(id)} />;
      })}
      {sender}
      {asks.length > 0 && (
        <span className="waiting-mark tab-aside" title="This message waits on your decision">
          Waiting on you
        </span>
      )}
    </div>
  );
}

/** A room's tab: its name, and its Linear project or initiative beside it. */
function RoomTab({ room, title, onClick }: { room: Room; title: string; onClick: () => void }) {
  const linear = useLinearName(room.linear);
  return (
    <button className="room-chip" title={title} onClick={onClick}>
      {room.name}
      {linear && <span className="tab-linear">{linear}</span>}
    </button>
  );
}
