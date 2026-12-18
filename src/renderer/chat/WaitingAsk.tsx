// An ask waiting on the person, at the bottom of the majordomo's chat:
// compact, its buttons only, under its thread's tab. Answered in words in the
// chat's own box ("Answer in chat"), or where it was asked (↑).

import type { Ask } from '../../shared/threads';
import { Icon } from '../icons';
import { AskAnswer } from '../needs-you/NeedsYouView';
import { showInChat } from '../rooms/RoomMessage';
import { useView } from '../store/view';
import { ThreadTab } from '../threads/ThreadParts';
import { askLine } from '../threads/threading';

/**
 * `asked`: the majordomo's message that asked it is in the chat, for ↑ to scroll to (its question
 * is under it, to open); without one, ↑ opens its thread, as the tab does.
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
  const line = askLine(ask);
  return (
    <div className="msg-about waiting-ask">
      <ThreadTab threadId={ask.threadId}>
        <button
          className="icon-btn"
          aria-label={asked ? 'Go to where it was asked' : 'Open its thread'}
          title={asked ? 'Go to where it was asked' : 'Open its thread'}
          onClick={() => (asked && ask.messageId ? showInChat(ask.messageId) : showThread(ask.threadId))}
        >
          <Icon name="up" />
        </button>
      </ThreadTab>
      <div className="thread-ask waits">
        <div className="thread-ask-q" title={line}>
          {line}
        </div>
        <AskAnswer ask={ask} roomName={null} compact answerInChat={answerInChat} />
      </div>
    </div>
  );
}
