// The majordomo's latest message about a room (ME-122): on the room's page, and
// as the room's label on the message in the majordomo's chat. Whether the room
// waits on the person is its questions and decisions in Needs-you (useWaitsIn):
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
 * On a message in the majordomo's chat about no thread: the room it's about
 * (tell_papa's, or the one a report is from), which opens its page; who sent
 * it, after the tab; and a mark when it asks something waiting on the person.
 */
export function RoomChips({ room: id, waits, sender }: { room?: string; waits?: boolean; sender?: ReactNode }) {
  const room = useRooms((s) => s.rooms.find((r) => r.id === id));
  const showRoom = useView((s) => s.showRoom);
  return (
    <div className="room-chips">
      {room && <RoomTab room={room} title={`About ${room.name}. Open its page`} onClick={() => showRoom(room.id)} />}
      {sender}
      {waits && <WaitingMark />}
    </div>
  );
}

/** "Waiting on you" isn't a name, so it isn't a tab but a status mark after them. */
export function WaitingMark() {
  return (
    <span className="waiting-mark tab-aside" title="This message asks something waiting on you">
      Waiting on you
    </span>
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
