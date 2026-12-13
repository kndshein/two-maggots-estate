// The majordomo's latest message about a room (ME-122): on the room's page, and
// as the room's label on the message in the majordomo's chat. Whether the room
// waits on the person is its open decisions and questions (waitsIn): a Waiting
// button (or mark) in the sidebar, a badge on its page, and a highlighted label on the message that
// asks.

import { Markdown } from '../chat/Markdown';
import { useAgents } from '../store/agents';
import { useRef, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useNeedsYou, useWaitsIn } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';
import { lab } from '../lab/flags';
import { labRuntime } from '../lab/runtime';

const WAITING_TITLE = 'Something in this room waits on you';

/** Opens the majordomo's chat at the message. */
export function showInChat(messageId: string): void {
  const lead = useAgents.getState().agents.find((a) => a.role === 'lead');
  if (!lead) return;
  useAgents.getState().select(lead.id);
  useView.getState().setFocusMessage(messageId);
}

/**
 * The majordomo's messages asking the open decisions about the room (null:
 * about no room), oldest first, and a way to step through them in its chat:
 * each call shows the next, starting over after the last. `count`: the
 * decisions; `messages`: the messages they're in.
 */
function useDecisionJumps(roomId: string | null): { count: number; messages: number; next: () => void } {
  // Each decision's message, oldest first: two decisions can share one.
  const asks = useNeedsYou(
    useShallow((s) =>
      s.items
        .filter((i) => i.kind === 'decision' && (i.room?.id ?? null) === roomId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .flatMap((i) => (i.kind === 'decision' && i.messageId ? [i.messageId] : [])),
    ),
  );
  const ids = [...new Set(asks)];
  const step = useRef(0);
  return {
    count: asks.length,
    messages: ids.length,
    next: () => {
      const n = step.current % ids.length;
      step.current = n + 1;
      showInChat(ids[n]!);
    },
  };
}

/**
 * Whether something about the room (null: about no room, for the majordomo's
 * entry) waits on the person: a Waiting button to its decisions in the
 * majordomo's chat, or, for what has no message to show (a question, a
 * decision from before), a mark. Nothing while nothing waits.
 */
export function RoomWaiting({ roomId }: { roomId: string | null }) {
  const room = useWaitsIn(roomId ?? '');
  const { count, messages, next } = useDecisionJumps(roomId);
  if (count) {
    const what = count === 1 ? 'the decision' : `the ${count} decisions`;
    const title = `Show ${what} ${roomId ? 'about this room ' : ''}waiting on you, in the majordomo’s chat${messages > 1 ? ' (oldest first: click again for the next)' : ''}`;
    return (
      <button className="waiting-btn" title={title} aria-label={title} onClick={next}>
        Waiting{count > 1 ? ` ${count}` : ''}
      </button>
    );
  }
  if (!roomId || !room) return null;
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
  /** ME-93 lab, round six (r6-name-tab): who sent it, after the tabs. */
  sender?: ReactNode;
}) {
  const rooms = useRooms((s) => s.rooms);
  const showRoom = useView((s) => s.showRoom);
  const ids = [
    ...new Set([...(about ? [about] : []), ...latest, ...asks.filter((a): a is string => a !== null)]),
  ];
  // ME-93 lab, round four (r4-waiting): "Waiting on you" isn't a name, so it isn't a
  // chip (r3-tab draws chips as name tabs) but a status mark after them.
  const mark = lab('r4-waiting');
  const waitsHere = asks.length > 0;
  return (
    <div className="room-chips">
      {asks.includes(null) && !mark && (
        <span className="room-chip waiting" title="This message waits on your decision">
          Waiting on you
        </span>
      )}
      {ids.map((id) => {
        const room = rooms.find((r) => r.id === id);
        if (!room) return null;
        const waiting = asks.includes(id);
        // ME-93 lab, round three: the room's Linear project or initiative beside its name.
        // The app would need the core to hand the name over; only the room page fetches it now.
        const linear = lab('r3-tab') && room.linear ? labRuntime.fake?.linearName(room.linear) : undefined;
        const what = [
          latest.includes(id) ? `The latest about ${room.name}` : `About ${room.name}`,
          ...(waiting ? ['waits on your decision here'] : []),
        ].join(', ');
        return (
          <button
            key={id}
            className={`room-chip ${waiting && !mark ? 'waiting' : ''}`}
            title={`${what}. Open its page`}
            onClick={() => showRoom(id)}
          >
            {room.name}
            {linear && <span className="lab-tab-linear">{linear}</span>}
          </button>
        );
      })}
      {sender}
      {mark && waitsHere && (
        <span className="lab-waiting-mark lab-tab-aside" title="This message waits on your decision">
          Waiting on you
        </span>
      )}
    </div>
  );
}
