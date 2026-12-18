// What the majordomo's chat and a thread's history share (ME-224): the reports
// folded as details under a message, and the thread's tab that opens its history.

import type { ChatMessage } from '../../shared/models';
import { senders } from '../../shared/senders';
import { papaAsks, type ThreadSummary } from '../../shared/threads';
import { Report } from '../chat/report';
import { WaitingMark } from '../rooms/RoomMessage';
import { useRooms } from '../store/rooms';
import { selectThread, useThreads } from '../store/threads';
import { useView } from '../store/view';

/** Agents' reports the majordomo's message is about: folded, closed until opened. */
export function Details({ reports }: { reports: readonly ChatMessage[] }) {
  if (reports.length === 0) return null;
  const from = senders(reports.flatMap((m) => (m.body.type === 'user' && m.body.from ? [m.body.from] : [])));
  return (
    <details className="thread-details">
      <summary>
        Details <span className="thread-details-from">· {from}</span>
      </summary>
      {reports.map((m) =>
        m.body.type === 'user' ? <Report key={m.id} from={m.body.from} text={m.body.text} /> : null,
      )}
    </details>
  );
}

/**
 * A thread's tab, on the majordomo's message that starts a run about it: its
 * title, its room, and how many asks are open in it. Opens its history.
 * `waits`: the message asks something still waiting on the person.
 */
export function ThreadTab({ threadId, waits }: { threadId: string; waits?: boolean }) {
  const summary = useThreads(selectThread(threadId));
  const room = useRooms((s) => s.rooms.find((r) => r.id === summary?.thread.roomId));
  const showThread = useView((s) => s.showThread);
  if (!summary) return null;
  const open = summary.asks.length;
  return (
    <div className="room-chips">
      <button
        className="room-chip"
        title="Open this thread’s whole history"
        onClick={() => showThread(threadId)}
      >
        <ThreadName summary={summary} />
        {room && <span className="tab-linear">{room.name}</span>}
      </button>
      {open > 0 && (
        <span className="tab-aside thread-open" title={`${papaAsks(summary).length} of them wait on you`}>
          {open} open
        </span>
      )}
      {waits && <WaitingMark />}
    </div>
  );
}

/** What a thread is called: its issue's id, if it has one, and its title. */
export function ThreadName({ summary: { thread } }: { summary: ThreadSummary }) {
  return (
    <>
      {thread.issue && <span className="thread-tab-issue">{thread.issue.id}</span>}
      {thread.title}
    </>
  );
}
