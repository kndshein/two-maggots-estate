// An ask waiting on the person, at the bottom of the majordomo's chat, in two
// lines: what it asks, with its thread and ↑, then its buttons. Answered in
// words in the chat's own box ("Answer in chat"), or where it was asked (↑).

import type { Ask } from '../../shared/threads';
import { Icon } from '../icons';
import { AskAnswer } from '../needs-you/NeedsYouView';
import { showInChat } from '../rooms/RoomMessage';
import { selectThread, useThreads } from '../store/threads';
import { useView } from '../store/view';
import { ThreadName } from '../threads/ThreadParts';
import { askLine } from '../threads/threading';

/**
 * `asked`: the majordomo's message that asked it is in the chat, for ↑ to scroll to (its question
 * is under it, to open); without one, ↑ opens its thread, as its title does. A question too long
 * for its line is cut short: whole on hover, where it was asked, and in its thread.
 */
export function WaitingAsk({
  ask,
  asked,
  answerInChat,
}: {
  ask: Ask;
  asked: boolean;
  answerInChat: () => void;
}) {
  const showThread = useView((s) => s.showThread);
  const summary = useThreads(selectThread(ask.threadId));
  const line = askLine(ask);
  const up = asked ? 'Go to where it was asked' : 'Open its thread';
  return (
    <div className="waiting-ask">
      <div className="waiting-ask-head">
        <span className="waiting-ask-q" title={line}>
          {line}
        </span>
        {summary && (
          <button
            className="waiting-ask-thread"
            title="Open this thread’s whole history"
            onClick={() => showThread(ask.threadId)}
          >
            <ThreadName summary={summary} />
          </button>
        )}
        <button
          className="icon-btn"
          aria-label={up}
          title={up}
          onClick={() => (asked && ask.messageId ? showInChat(ask.messageId) : showThread(ask.threadId))}
        >
          <Icon name="up" />
        </button>
      </div>
      <div className="waiting-ask-do">
        <AskAnswer ask={ask} roomName={null} compact answerInChat={answerInChat} />
      </div>
    </div>
  );
}
