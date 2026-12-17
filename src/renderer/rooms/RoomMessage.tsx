// The latest message about a room (ME-122), from the room's newest thread
// (ME-224), on the room's page; whether the room waits on the person is whether
// one of its threads does. And, on a message in the majordomo's chat that
// doesn't start a thread's run, its room's tab (when it's in no thread) and a
// mark when it asks the person.

import { Markdown } from '../chat/Markdown';
import { useAgents } from '../store/agents';
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { roomThreads, waitsOnPapa } from '../../shared/threads';
import { useThreads } from '../store/threads';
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
  const threads = useThreads((s) => s.threads);
  const showThread = useView((s) => s.showThread);
  const mine = useMemo(() => roomThreads(roomId, threads), [roomId, threads]);
  // The newest thread with a message in it: one with only an ask so far has nothing to show yet.
  const newest = mine.find((s) => s.latest);
  if (!newest?.latest) return null;
  const { latest, thread } = newest;
  return (
    <>
      <h3>
        {/* Its thread's latest: the majordomo's, or the person's when it hasn't written in it. */}
        Latest in its threads{' '}
        {mine.some(waitsOnPapa) && <span className="rp-count rp-waits">Waiting on you</span>}
      </h3>
      <div className="rp-latest">
        <div className={latest.from === 'person' ? 'msg msg-user' : 'msg msg-assistant'}>
          <Markdown text={latest.text} />
        </div>
        <div className="rp-latest-meta">
          <span>{latest.from === 'person' ? 'You' : 'The majordomo'}</span>
          <span>{new Date(latest.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
          <button className="link" onClick={() => showThread(thread.id, latest.messageId)}>
            Open the thread: {thread.title}
          </button>
        </div>
      </div>
    </>
  );
}

/**
 * On a message in the majordomo's chat without a thread's tab: the room it's
 * about (tell_papa's, or the one a report is from), which opens its page, when
 * it's in no thread; who sent it, after the tab; and a mark when it asks
 * something waiting on the person.
 */
export function RoomChips({
  room: id,
  waits,
  sender,
}: {
  room?: string;
  waits?: boolean;
  sender?: ReactNode;
}) {
  const room = useRooms((s) => s.rooms.find((r) => r.id === id));
  const showRoom = useView((s) => s.showRoom);
  return (
    <div className="room-chips">
      {room && (
        <RoomTab room={room} title={`About ${room.name}. Open its page`} onClick={() => showRoom(room.id)} />
      )}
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
