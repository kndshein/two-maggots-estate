// A thread's whole history (ME-224), the 'thread' panel: every message about it
// from every chat, oldest first and the newest at the bottom; agents' reports
// folded as details under the majordomo's message about them; each ask inline
// with its answer; a box to write in the thread; and a way to move a message
// the majordomo placed in the wrong one.

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../../shared/models';
import { repliedInThread } from '../../shared/replied';
import type { Ask, ThreadEntry, ThreadHistory } from '../../shared/threads';
import { Markdown } from '../chat/Markdown';
import { NoteText } from '../chat/NoteText';
import { Report } from '../chat/report';
import { sendKey } from '../chat/composer-keys';
import { TranscriptRow, useTranscriptMeta } from '../chat/transcript';
import { estate } from '../estate';
import { attempt } from '../store/app';
import { threadDraftKey, useDrafts } from '../store/drafts';
import { useRooms } from '../store/rooms';
import { selectThread, takeBack, useThreads } from '../store/threads';
import { useAgents } from '../store/agents';
import { useChat } from '../store/chat';
import { Icon } from '../icons';
import { useShallow } from 'zustand/react/shallow';
import { useView } from '../store/view';
import { askAnswer, askLine, historyRows, splitPart } from './threading';
import { Details } from './ThreadParts';
import { AskAnswer } from '../needs-you/NeedsYouView';
import { useFollowBottom } from '../follow-bottom';

/** How long a message shown from elsewhere stays highlighted. */
const FOCUS_MS = 2000;

export function ThreadView() {
  const threadId = useView((s) => s.threadId);
  const history = useThreads((s) => (threadId ? s.histories[threadId] : undefined));
  // The thread this opening's load is done for: a copy kept from before may lack the message to show.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!threadId) return;
    let current = true;
    void attempt(() => useThreads.getState().load(threadId)).finally(() => current && setLoadedFor(threadId));
    return () => {
      current = false;
    };
  }, [threadId]);
  if (!threadId) return null;
  if (!history)
    return (
      <section className="chat thread-view">
        <div className="transcript">
          <div className="empty">
            <p>Loading the thread…</p>
          </div>
        </div>
      </section>
    );
  return <ThreadHistoryView history={history} fresh={loadedFor === threadId} />;
}

/**
 * The history once loaded: what ThreadView shows, and what tests render.
 * `fresh`: loaded since the thread opened, so a message to show that isn't in it isn't in the thread.
 */
export function ThreadHistoryView({ history, fresh = true }: { history: ThreadHistory; fresh?: boolean }) {
  const { thread } = history;
  const summary = useThreads(selectThread(thread.id));
  const room = useRooms((s) => s.rooms.find((r) => r.id === thread.roomId));
  const rows = useMemo(() => historyRows(history), [history]);
  const messages = useMemo(() => history.entries.map((e) => e.message), [history]);
  const replied = useMemo(() => repliedInThread(history), [history]);
  const metas = useTranscriptMeta(messages, replied);
  const metaOf = useMemo(() => new Map(metas.map((r) => [r.message.id, r.meta])), [metas]);
  const asks = useMemo(() => new Map(history.asks.map((a) => [a.id, a])), [history]);
  // Asks the person's own message here answers: that message says what, so the ask needn't again.
  const answeredHere = useMemo(
    () => new Set(history.entries.flatMap((e) => (e.role === 'answers' ? e.askIds : []))),
    [history],
  );
  const open = summary?.asks.length ?? history.asks.filter((a) => a.resolvedAt === null).length;

  const {
    ref: scrollerRef,
    following: followingRef,
    onScroll,
  } = useFollowBottom<HTMLDivElement>(thread.id, rows.length);

  // A message picked elsewhere (a room's page, a notification): after the jump to the newest above.
  const focus = useView((s) => s.focusMessage);
  const unfocus = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!focus || !el) return;
    // A report folded as details is found by the message it's under.
    const shown = history.entries.find((e) => e.details.some((d) => d.id === focus))?.message.id ?? focus;
    const target = el.querySelector<HTMLElement>(`[data-msg="${CSS.escape(shown)}"]`);
    // Not in an older copy: kept until the fresh one is in.
    if (!target && !fresh) return;
    // Not in this thread: dropped, not left for another view to jump to later.
    useView.getState().setFocusMessage(null);
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    followingRef.current = false;
    target.classList.add('focused');
    clearTimeout(unfocus.current);
    unfocus.current = setTimeout(() => target.classList.remove('focused'), FOCUS_MS);
  }, [focus, fresh, history, rows, scrollerRef, followingRef]);
  useEffect(() => () => clearTimeout(unfocus.current), []);

  return (
    <section className="chat thread-view">
      <header className="chat-header thread-header">
        <h2 className="header-name">
          {thread.issue && (
            <a className="thread-tab-issue" href={thread.issue.url} target="_blank" rel="noreferrer">
              {thread.issue.id}
            </a>
          )}
          {thread.title}
        </h2>
        <div className="header-details">
          {room && <span className="thread-room">{room.name}</span>}
          {open > 0 && <span className="thread-open">{open} open</span>}
        </div>
      </header>
      <div className="transcript-wrap">
        <div className="transcript" ref={scrollerRef} onScroll={onScroll}>
          {rows.length === 0 && (
            <div className="empty">
              <p>Nothing in this thread yet.</p>
            </div>
          )}
          {rows.map((r) =>
            r.kind === 'ask' ? (
              <AskInline
                key={`ask-${r.ask.id}`}
                ask={r.ask}
                answeredHere={answeredHere.has(r.ask.id)}
                roomName={room?.name ?? null}
              />
            ) : (
              <Fragment key={r.entry.message.id}>
                <TranscriptRow meta={metaOf.get(r.entry.message.id)!}>
                  <Entry entry={r.entry} threadId={thread.id} asks={asks} />
                </TranscriptRow>
                {r.asks.map((a) => (
                  <AskInline
                    key={`ask-${a.id}`}
                    ask={a}
                    answeredHere={answeredHere.has(a.id)}
                    roomName={room?.name ?? null}
                  />
                ))}
              </Fragment>
            ),
          )}
        </div>
      </div>
      <ThreadQueue threadId={thread.id} />
      <ThreadComposer threadId={thread.id} onSent={() => (followingRef.current = true)} />
    </section>
  );
}

/** One message of the history, with its details and a way to move it. */
function Entry({
  entry,
  threadId,
  asks,
}: {
  entry: ThreadEntry;
  threadId: string;
  asks: ReadonlyMap<string, Ask>;
}) {
  const { message: m } = entry;
  const answering =
    entry.role === 'answers' || entry.role === 'settles'
      ? entry.askIds.flatMap((id) => (asks.has(id) ? [askLine(asks.get(id)!)] : []))
      : [];
  // Move to… sits beside the message, by its time, so it takes no room under it.
  return (
    <>
      <div className="thread-entry" data-msg={m.id}>
        {answering.length > 0 && (
          <div className="msg-answer-to">
            {entry.role === 'answers' ? 'Answering' : 'Settles'}: {answering.join(' · ')}
          </div>
        )}
        <EntryBody m={m} part={entry.part} />
        <Details reports={entry.details} />
      </div>
      {entry.role === 'in' && <MoveTo messageId={m.id} from={threadId} />}
    </>
  );
}

function EntryBody({ m, part }: { m: ChatMessage; part: ThreadEntry['part'] }) {
  const b = m.body;
  switch (b.type) {
    case 'user': {
      if (b.from) return <Report from={b.from} text={b.text} />;
      const split = splitPart(b.text, part);
      // The person's words about this thread are marked; the rest of their message, about other threads, is dimmed.
      return split ? (
        <div className="msg msg-user thread-parts">
          {split.before && <span className="thread-aside">{split.before}</span>}
          <mark className="thread-part">{split.part}</mark>
          {split.after && <span className="thread-aside">{split.after}</span>}
        </div>
      ) : (
        <div className="msg msg-user">
          <Markdown text={b.text} />
        </div>
      );
    }
    case 'assistant':
      return (
        <div className="msg msg-assistant">
          <Markdown text={b.text} />
        </div>
      );
    case 'note':
      return (
        <div className="msg-note">
          <NoteText b={b} />
        </div>
      );
    case 'error':
      return <div className="msg-note msg-error">{b.message}</div>;
    default:
      return null;
  }
}

/**
 * An ask, inline: what it asks, who it waits on while open, and its answer once
 * given. `answeredHere`: a message of the person's in the thread answers it,
 * which shows the answer already. While it waits on the person it's answered
 * here as in Needs-you, going by the threads' list (fresher than the history,
 * which loads again after it). `collapsed` (under the majordomo's message
 * that asked it, in its chat): only while it waits on the person, folded to
 * what it asks until opened.
 */
export function AskInline({
  ask,
  answeredHere,
  roomName,
  collapsed,
}: {
  ask: Ask;
  answeredHere?: boolean;
  roomName: string | null;
  collapsed?: boolean;
}) {
  const live = useThreads((s) =>
    s.threads.find((t) => t.thread.id === ask.threadId)?.asks.find((a) => a.id === ask.id),
  );
  if (live?.waitsOn === 'papa' && collapsed)
    return (
      <details className="thread-ask waits">
        <summary className="thread-ask-q">
          <span className="thread-ask-line">{askLine(live)}</span>
          <span className="waiting-mark">Waits on you</span>
        </summary>
        <AskAnswer ask={live} roomName={roomName} />
      </details>
    );
  if (collapsed) return null;
  if (live?.waitsOn === 'papa')
    return (
      <div className="thread-ask waits">
        <div className="thread-ask-q">
          <span className="waiting-mark">Waits on you</span>
        </div>
        <AskAnswer ask={live} roomName={roomName} />
      </div>
    );
  const answer = answeredHere ? null : askAnswer(ask);
  const options = ask.kind === 'question' ? ask.options : undefined;
  const waits = ask.resolvedAt === null && ask.waitsOn === 'papa';
  const state = waits
    ? 'Waits on you'
    : ask.resolvedAt === null
      ? 'Waits on the majordomo'
      : answer
        ? null
        : answeredHere
          ? 'Answered'
          : 'Closed';
  return (
    <div className={waits ? 'thread-ask waits' : 'thread-ask'}>
      <div className="thread-ask-q">
        {askLine(ask)}
        {state && <span className={waits ? 'waiting-mark' : 'hint'}>{state}</span>}
      </div>
      {options && options.length > 0 && (
        <ul className="thread-ask-options">
          {options.map((o) => (
            <li key={o}>{o}</li>
          ))}
        </ul>
      )}
      {answer && <div className="thread-ask-answer">Answered: {answer}</div>}
    </div>
  );
}

/** Moves a message the majordomo placed here to the thread it's really about. */
function MoveTo({ messageId, from }: { messageId: string; from: string }) {
  const others = useThreads((s) => s.threads);
  const targets = useMemo(() => others.filter((t) => t.thread.id !== from), [others, from]);
  if (targets.length === 0) return null;
  return (
    <select
      className="thread-move"
      aria-label="Move to another thread"
      value=""
      onChange={(e) => {
        const to = e.currentTarget.value;
        if (to) void attempt(() => estate.invoke('threads.move', { messageId, from, to }));
      }}
    >
      <option value="">Move to…</option>
      {targets.map((t) => (
        <option key={t.thread.id} value={t.thread.id}>
          {t.thread.title}
        </option>
      ))}
    </select>
  );
}

/** Its replies waiting in the majordomo's queue, as the majordomo's chat shows them, each to take back. */
function ThreadQueue({ threadId }: { threadId: string }) {
  const leadId = useAgents((s) => s.agents.find((a) => a.role === 'lead')?.id);
  const queued = useChat(
    useShallow((s) => (leadId ? (s.queued[leadId] ?? []) : []).filter((q) => q.inThread === threadId)),
  );
  if (!leadId || !queued.length) return null;
  return (
    <div className="queue" aria-label="Queued for the majordomo">
      <div className="queue-head">Queued: each goes in when the majordomo finishes its reply.</div>
      {queued.map((q) => (
        <div key={q.id} className="queue-item">
          <span className="queue-from">You</span>
          <span className="queue-text">{q.text}</span>
          <button
            className="icon"
            aria-label="Take it back to edit"
            title="Take it back to edit"
            onClick={() => void attempt(() => takeBack(leadId, q))}
          >
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Writes in the thread: to the majordomo, already placed in it. */
function ThreadComposer({ threadId, onSent }: { threadId: string; onSent: () => void }) {
  const key = threadDraftKey(threadId);
  const draft = useDrafts((s) => s.drafts[key] ?? '');
  const setDraft = useDrafts((s) => s.setDraft);
  const send = useCallback(() => {
    if (!draft.trim()) return;
    void useThreads.getState().reply(threadId);
    onSent();
  }, [draft, onSent, threadId]);
  return (
    <footer className="composer">
      <textarea
        value={draft}
        placeholder="Write in this thread…"
        aria-label="Write in this thread"
        onChange={(e) => setDraft(key, e.target.value)}
        onKeyDown={(e) => {
          const how = sendKey({
            key: e.key,
            shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey,
            isComposing: e.nativeEvent.isComposing,
          });
          if (how) {
            e.preventDefault();
            send();
          }
        }}
        rows={1}
      />
      <button className="btn primary" onClick={send} disabled={!draft.trim()}>
        Send
      </button>
    </footer>
  );
}
