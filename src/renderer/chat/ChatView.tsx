import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import type { Agent, ChatMessage, IssueRef, QueuedMessage, Room } from '../../shared/models';
import { APP_SENDER, sameIssue } from '../../shared/models';
import { READ_ONLY_ENGINES } from '../../shared/agent-events';
import { useTimeNow } from '../issue-time';
import { NEAR_BOTTOM, useBottomOnResize } from '../follow-bottom';
import { useAgents } from '../store/agents';
import { AskAnswer } from '../needs-you/NeedsYouView';
import { attempt, useAppState } from '../store/app';
import { loadTranscript } from '../store/bridge';
import { useChat } from '../store/chat';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';
import { RoomChips } from '../rooms/RoomMessage';
import { estate } from '../estate';
import { PermissionPrompt } from './PermissionPrompt';
import { TerminalView } from './TerminalView';
import { ToolCard } from './ToolCard';
import { Markdown } from './Markdown';
import { NoteText } from './NoteText';
import { Report, summaryLine } from './report';
import { senderLabel } from '../../shared/senders';
import { repliedByThreads, repliedInWorkersChat } from '../../shared/replied';
import type { Ask, MessageThreads } from '../../shared/threads';
import { sendAnswer, takeBack, useThreads } from '../store/threads';
import { AskInline } from '../threads/ThreadView';
import { WaitingAsk } from './WaitingAsk';
import { Details, ThreadTab } from '../threads/ThreadParts';
import {
  answersInWords,
  askLine,
  chatSaid,
  chatWaiting,
  drawnHeaders,
  foldDetails,
  NONE_PINNED,
  openAsks,
  personAsksOf,
  pinnedBefore,
  type ChatThreading,
} from '../threads/threading';
import { useShallow } from 'zustand/react/shallow';
import { sendKey } from './composer-keys';
import { ANSWERING_KEY, cardDraftKey, pinAsk, unpinAsk, useDrafts } from '../store/drafts';
import { BUSY_STATUSES } from '../status';
import { Icon } from '../icons';
import { ChatHeader } from './ChatHeader';
import { nameClass } from './names';
import {
  firstDrawn,
  follow,
  FOLLOWING,
  type FollowEvent,
  newestShown,
  SHOWN_PAGE,
  TranscriptRow,
  useTranscriptMeta,
  type RowMeta,
} from './transcript';
import { DEV_SCRIPT_NAME } from '../../shared/dev-servers';

const NO_MESSAGES: ChatMessage[] = [];
const NO_QUEUE: QueuedMessage[] = [];
const NO_ROOMS: Room[] = [];
const NO_THREADING: ChatThreading = {};
const NO_ASKS: Ask[] = [];

/** A path's last folder, on either platform's separators. */
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** How long a message shown from a room's page stays highlighted. */
const FOCUS_MS = 2000;

/**
 * Memoised: the chat re-renders on each new message, status or prompt, and old messages don't change.
 * `thread`: the thread whose run of the majordomo's answers starts here, for its tab. `waits`: it
 * asks something still waiting on the person. `details`: agents' reports folded under it.
 * `answers`: for the person's answer to an ask, what it asked (null: not known here).
 */
const Message = memo(function Message({
  m,
  thread,
  inThread,
  waits,
  details,
  answers,
}: {
  m: ChatMessage;
  /** The thread whose run it starts: its tab goes on it. */
  thread?: string;
  /** In a thread, on the run its tab starts: a room tab would repeat it. */
  inThread?: boolean;
  waits?: boolean;
  details?: readonly ChatMessage[];
  answers?: string | null;
}) {
  // A string or undefined, so the message re-renders only when its report's room changes.
  const fromRoom = useAgents((s) => reportRoom(m.body, s.agents));
  const room = inThread ? undefined : m.body.type === 'assistant' ? m.body.roomId : fromRoom;
  if (answers !== undefined) {
    return (
      <div className="msg-answer" data-msg={m.id}>
        <div className="msg-answer-to">{answers ? `Answering: ${answers}` : 'Answering a question'}</div>
        <MessageBody m={m} />
      </div>
    );
  }
  const folded = details?.length ? <Details reports={details} /> : null;
  if (!thread && !waits && !room)
    return folded ? (
      <div className="msg-about" data-msg={m.id}>
        <MessageBody m={m} />
        {folded}
      </div>
    ) : (
      <MessageBody m={m} jumpable />
    );
  // A report on its room's tab has its sender's name beside the tab.
  const nameBeside = Boolean(room && fromRoom);
  return (
    <div className="msg-about" data-msg={m.id}>
      {thread ? (
        <ThreadTab threadId={thread} waits={waits} />
      ) : (
        <RoomChips room={room} waits={waits} sender={nameBeside ? <Sender b={m.body} /> : undefined} />
      )}
      <MessageBody m={m} nameBeside={nameBeside} />
      {folded}
    </div>
  );
});

/**
 * A message's row, with the person's asks it puts to them below it. Each a
 * row the threads changing leaves as it was isn't drawn again.
 */
const Row = memo(function Row({
  meta,
  below,
  ...message
}: { meta: RowMeta; below: Ask[] } & ComponentProps<typeof Message>) {
  return (
    <TranscriptRow
      meta={meta}
      row={message.m.id}
      below={below.map((a) => (
        <AskInline key={a.id} ask={a} roomName={null} collapsed />
      ))}
    >
      <Message {...message} />
    </TranscriptRow>
  );
});

/** Who sent a report, as its name line reads, and the colour for them. */
function useSender(b: ChatMessage['body']): { label: string; nameClass: string | undefined } {
  // Only messages labelled with rooms follow them, so a room change doesn't re-render every message.
  const rooms = useRooms((s) =>
    b.type === 'user' && (b.fromAgentIds?.length || b.fromRoomIds?.length) ? s.rooms : NO_ROOMS,
  );
  // A string, so a message re-renders only when its own label changes, not on every agent's status.
  const label = useAgents((s) => {
    if (b.type !== 'user' || !b.from) return '';
    // Its room is on its tab instead, so the name line leaves it out.
    const tabbed = reportRoom(b, s.agents) !== undefined;
    return senderLabel(
      b.from,
      b.fromAgentIds,
      s.agents,
      tabbed ? NO_ROOMS : rooms,
      tabbed ? undefined : b.fromRoomIds,
    );
  });
  // The app's own notices get no colour, even about a worker; the majordomo's
  // messages carry no ids, so only its name tells them apart.
  const nameRole = useAgents((s) => {
    if (b.type !== 'user' || !b.from || b.from === APP_SENDER) return null;
    if (b.fromAgentIds?.length) return 'worker';
    return s.agents.some((a) => a.role === 'lead' && a.name === b.from) ? 'lead' : null;
  });
  return { label, nameClass: nameClass(nameRole) };
}

/** The sender's name beside its report's tab. */
function Sender({ b }: { b: ChatMessage['body'] }) {
  const { label, nameClass } = useSender(b);
  return <span className={`tab-aside tab-name ${nameClass ?? ''}`}>{label}</span>;
}

/**
 * The one room a report is from, which goes on its file tab as the majordomo's
 * rooms do, rather than in its name line. None when it's from several rooms or none.
 */
function reportRoom(b: ChatMessage['body'], agents: Agent[]): string | undefined {
  if (b.type !== 'user' || !b.from) return undefined;
  // As senderLabel reads them: the agents' rooms when it names agents, else the rooms it names.
  const ids = b.fromAgentIds?.length
    ? b.fromAgentIds.map((id) => agents.find((a) => a.id === id)?.roomId ?? null)
    : (b.fromRoomIds ?? []);
  const one = new Set(ids);
  return one.size === 1 ? ([...one][0] ?? undefined) : undefined;
}

/**
 * `jumpable`: it holds the message's id, for the chat to scroll to it (focusMessage).
 * `nameBeside`: its sender's name is beside its tab, so not in it.
 */
function MessageBody({
  m,
  jumpable,
  nameBeside,
}: {
  m: ChatMessage;
  jumpable?: boolean;
  nameBeside?: boolean;
}) {
  const jump = jumpable ? m.id : undefined;
  const b = m.body;
  const select = useAgents((s) => s.select);
  const linked = useAgents((s) =>
    b.type === 'note' && b.agentId ? s.agents.find((a) => a.id === b.agentId) : undefined,
  );
  const sender = useSender(b);
  const from = nameBeside ? undefined : sender.label;
  switch (b.type) {
    case 'user':
      if (b.from)
        return jump ? (
          <div data-msg={jump}>
            <Report from={from} text={b.text} nameClass={sender.nameClass} />
          </div>
        ) : (
          <Report from={from} text={b.text} nameClass={sender.nameClass} />
        );
      return (
        <div className="msg msg-user">
          <Markdown text={b.text} />
        </div>
      );
    case 'note':
      return (
        <div className="msg-note">
          <NoteText b={b} />
          {linked && (
            <>
              {' '}
              <button className="link" onClick={() => select(linked.id)}>
                Open {linked.name}
              </button>
            </>
          )}
        </div>
      );
    case 'assistant':
      return (
        <div className="msg msg-assistant" data-msg={jump}>
          <Markdown text={b.text} />
        </div>
      );
    case 'tool':
      return <ToolCard body={b} msgId={jump} />;
    case 'turn_end':
      if (b.result === 'interrupted') return <div className="msg-note">Interrupted</div>;
      if (b.result === 'error')
        return <div className="msg-note msg-error">{b.text ?? 'The turn ended with an error.'}</div>;
      if (b.result === 'limited')
        return <div className="msg-note msg-error">{b.text ?? 'Stopped at the usage limit.'}</div>;
      return <div className="turn-rule" aria-hidden />;
    case 'error':
      return <div className="msg-note msg-error">{b.message}</div>;
  }
}

interface KeepInViewProps {
  scroller: RefObject<HTMLDivElement | null>;
  /** The pinned messages' ids. */
  pinned: ReadonlySet<string>;
  /** The window's first message. */
  first: string | undefined;
  following: boolean;
  onScrolled(top: number): void;
}

/**
 * A pinned message leaving above the view (its ask answered) would pull what's in view up by its
 * height: the window's first row is kept where it was. A class for getSnapshotBeforeUpdate, which
 * measures before the row is gone. Draws nothing. Following, the chat goes to the bottom anyway.
 */
class KeepInView extends Component<KeepInViewProps> {
  override getSnapshotBeforeUpdate(prev: KeepInViewProps): number | null {
    const { scroller, pinned, first, following } = this.props;
    const el = scroller.current;
    if (!el || following || !first || prev.pinned === pinned || prev.first !== first) return null;
    const top = el.getBoundingClientRect().top;
    const above = [...prev.pinned].some((id) => {
      const gone = !pinned.has(id) && rowOf(el, id);
      return gone && gone.getBoundingClientRect().top < top;
    });
    const anchor = above && rowOf(el, first);
    return anchor ? anchor.getBoundingClientRect().top - top : null;
  }

  override componentDidUpdate(_: KeepInViewProps, __: unknown, was: number | null): void {
    const el = this.props.scroller.current;
    const anchor = was !== null && el && this.props.first ? rowOf(el, this.props.first) : null;
    if (!el || !anchor) return;
    // Nothing when the browser's own scroll anchoring has kept it already.
    el.scrollTop += anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - was!;
    this.props.onScrolled(el.scrollTop);
  }

  override render() {
    return null;
  }
}

const rowOf = (el: HTMLElement, id: string) =>
  el.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);

/** The Linear issue of the agent's latest task, looked up again as tasks start. */
function useAgentIssue(agent: Agent): IssueRef | null {
  const [issue, setIssue] = useState<IssueRef | null>(null);
  const working = BUSY_STATUSES.includes(agent.status);
  useEffect(() => {
    if (agent.role === 'lead') return;
    let current = true;
    void estate
      .invoke('agents.issue', { id: agent.id })
      .then((i) => current && setIssue(i))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [agent.id, agent.role, working]);
  return issue;
}

export function ChatView({ agent }: { agent: Agent }) {
  const messages = useChat((s) => s.messages[agent.id] ?? NO_MESSAGES);
  const permissions = useChat((s) => s.permissions[agent.id]);
  const rooms = useRooms((s) => s.rooms);
  const room = rooms.find((r) => r.id === agent.roomId);
  const isLead = agent.role === 'lead';
  const terminal = useAppState((s) => s.terminals.find((t) => t.agentId === agent.id));
  // Its dev script, which the menu's Start dev server runs: its other processes don't count.
  const devServer = useAppState((s) =>
    s.devServers.some((d) => d.agentId === agent.id && d.name === DEV_SCRIPT_NAME),
  );
  const [tab, setTab] = useState<'chat' | 'terminal'>(terminal ? 'terminal' : 'chat');
  const queued = useChat((s) => s.queued[agent.id] ?? NO_QUEUE);
  // Compared item by item, so agents' status changes don't re-render the chat.
  const queueLabels = useAgents(
    useShallow((s) =>
      queued.map((q) =>
        q.from ? senderLabel(q.from, q.fromAgentIds, s.agents, rooms, q.fromRoomIds) : 'You',
      ),
    ),
  );
  const issue = useAgentIssue(agent);
  const issueTimes = useAppState((s) => s.issueTimes);
  const issueTime = issue ? issueTimes.find((t) => sameIssue(t.issue.id, issue.id)) : undefined;
  const now = useTimeNow(issueTimes);
  const [escArmed, setEscArmed] = useState(false);
  // The majordomo's chat by threads (ME-224): reports folded under its messages aren't listed again.
  const threading = useChat((s) => (isLead ? s.threading : NO_THREADING));
  const threads = useThreads((s) => s.threads);
  const threadsLoaded = useThreads((s) => s.loaded);
  const asks = useMemo(() => openAsks(threads), [threads]);
  // Answered here as well as in Needs-you and the thread.
  const waiting = useMemo(() => chatWaiting(asks.values(), agent.id, isLead), [asks, agent.id, isLead]);
  // The ask the box answers ("Answer in chat"), while it's at the bottom to answer: one on its way
  // (queued, say) isn't, until it's taken back.
  const pinnedId = useDrafts((s) => (isLead ? s.drafts[ANSWERING_KEY] : undefined));
  const answering = waiting.find((a) => a.id === pinnedId && answersInWords(a));
  // Its words go in the ask's own box, so they're the same half-typed answer wherever it shows.
  const draftKey = answering ? cardDraftKey(answering.id) : agent.id;
  const draft = useDrafts((s) => s.drafts[draftKey] ?? '');
  const setDraftText = useDrafts((s) => s.setDraft);
  const setDraft = (next: string | ((d: string) => string)) =>
    setDraftText(
      draftKey,
      typeof next === 'function' ? next(useDrafts.getState().drafts[draftKey] ?? '') : next,
    );
  const { listed, details } = useMemo(() => foldDetails(messages, threading), [messages, threading]);
  // What each queued answer and each of the person's answers here answers, if it's still open.
  const askText = (id: string | undefined) => {
    const a = id ? asks.get(id) : undefined;
    return a ? askLine(a) : null;
  };
  // Its ask, while open; answering closes it, so most often the thread it was in.
  const answerText = (t: MessageThreads) =>
    askText(t.askIds[0]) ?? threads.find((s) => s.thread.id === t.threadIds[0])?.thread.title ?? null;
  const replied = useMemo(
    () =>
      isLead
        ? // Until the threads come, every ask counts as open: none is known to be answered.
          repliedByThreads(chatSaid(messages, threading), (id) => !threadsLoaded || asks.has(id))
        : repliedInWorkersChat(messages),
    [isLead, messages, threading, asks, threadsLoaded],
  );
  // A jump into the thread panel is the thread's to take, not the chat's.
  const focus = useView((s) => (isLead && s.panel !== 'thread' ? s.focusMessage : null));
  // Follows new output only while the person is at the bottom: scrolled up, they stay where they are.
  // Only the newest messages are drawn while it follows. Not following, the first one drawn stays
  // put (`from`), so new messages don't push the one they're reading out from above. Kept by id:
  // the history loading in front of the live messages doesn't move it.
  const [view, setView] = useState(FOLLOWING);
  // The same, read by scroll handlers between renders.
  const viewRef = useRef(view);
  const apply = useCallback((e: FollowEvent) => {
    const next = follow(viewRef.current, e);
    if (next === viewRef.current) return;
    viewRef.current = next;
    setView(next);
  }, []);
  const fromAt = view.from === null ? -1 : listed.findIndex((m) => m.id === view.from);
  const drawnFrom = fromAt === -1 ? newestShown(listed.length) : fromAt;
  const loaded = useChat((s) => Boolean(s.loaded[agent.id]));
  // A message picked on a room's page among the earlier ones: drawn from it in the render the jump
  // below runs after, so it finds it, then stops following there.
  const focusAt = focus ? listed.findIndex((m) => m.id === focus) : -1;
  // Its messages still waiting on the person from before the window are drawn anyway, above it. A
  // jump to one scrolls to it there, so the window stays as it is.
  const pinnedAtWindow = useMemo(
    () => (isLead ? pinnedBefore(listed, drawnFrom, threading, asks) : NONE_PINNED),
    [isLead, listed, drawnFrom, threading, asks],
  );
  const focusPinned = focus !== null && pinnedAtWindow.ids.has(focus);
  const start = firstDrawn(drawnFrom, focusAt, loaded && tab === 'chat', focusPinned);
  const pinned = useMemo(
    () => (start === drawnFrom || !isLead ? pinnedAtWindow : pinnedBefore(listed, start, threading, asks)),
    [start, drawnFrom, isLead, pinnedAtWindow, listed, threading, asks],
  );
  const shown = useMemo(() => (start ? listed.slice(start) : listed), [listed, start]);
  const headers = useMemo(() => drawnHeaders(pinned, shown, threading), [pinned, shown, threading]);
  const rows = useTranscriptMeta(shown, replied);
  const pinnedMessages = useMemo(
    () => pinned.rows.flatMap((r) => (r.kind === 'message' ? [r.message] : [])),
    [pinned],
  );
  const pinnedMeta = useTranscriptMeta(pinnedMessages, replied);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const waitingList = useRef<HTMLDivElement>(null);
  const busy = BUSY_STATUSES.includes(agent.status);
  // Waiting on background work counts as busy (Interrupt stops it), but a message starts a turn at once.
  const replying = busy && agent.status !== 'waiting_background';
  // At work on its reply, shown as a placeholder: its text comes whole, as a message, when it's written.
  const writing = replying && agent.status !== 'queued' && agent.status !== 'waiting_permission';

  useEffect(() => {
    void loadTranscript(agent.id);
    input.current?.focus();
    if (isLead) {
      void attempt(async () => {
        const queued = await estate.invoke('agents.queued', { id: agent.id });
        // An update from main that came first is newer than this answer.
        if (!useChat.getState().queued[agent.id]) useChat.getState().setQueued(agent.id, queued);
      });
    }
  }, [agent.id, isLead]);

  // Read by pin, which scroll handlers call between renders.
  const latest = useRef(listed);
  useLayoutEffect(() => {
    latest.current = listed;
  }, [listed]);
  const pin = useCallback(
    (value: boolean) =>
      apply(
        value
          ? { type: 'bottom' }
          : { type: 'up', first: latest.current[newestShown(latest.current.length)]?.id ?? null },
      ),
    [apply],
  );
  /** Where the transcript was last scrolled to, to tell which way the next scroll went. */
  const lastTop = useRef(0);
  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    pin(true);
  }, [pin]);
  // By direction, not just distance: a smooth scroll's first frame upwards can still be within
  // NEAR_BOTTOM, and counting that as the bottom would let the next message pull them back.
  // Content shrinking clamps the scroll up too, but always to the very end, which still counts.
  const onScroll = () => {
    const el = scroller.current;
    // At lastTop: the chat's own scroll (it sets lastTop with it, and follows or not itself), such as
    // Show earlier keeping the view, which can land at the bottom without the person going there.
    if (!el || el.scrollTop === lastTop.current) return;
    const up = el.scrollTop < lastTop.current;
    lastTop.current = el.scrollTop;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap <= 1) pin(true);
    else if (up) pin(false);
    else if (gap <= NEAR_BOTTOM) pin(true);
  };

  // The first message drawn when this last ran: rows let go above lower the scroll too, so a step
  // of the newest ones isn't taken for the person scrolling up.
  const lastStart = useRef(start);
  // The last one's id as well as the count: a message coming in as a report folds under it keeps the count.
  const lastListed = listed.at(-1)?.id;
  // By id, not count: one answered as another comes keeps the count, and the new one can be taller.
  const waitingIds = waiting.map((a) => a.id).join(' ');
  useLayoutEffect(() => {
    const el = scroller.current;
    const shifted = lastStart.current !== start;
    lastStart.current = start;
    if (!viewRef.current.following || !el) return;
    // Scrolled up since, though its scroll event hasn't come yet: leave them there.
    if (!shifted && el.scrollTop < lastTop.current && el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
      lastTop.current = el.scrollTop;
      pin(false);
      return;
    }
    toBottom();
  }, [pin, toBottom, listed.length, lastListed, start, pinned, writing, permissions?.length, waitingIds]);
  // The queue, the ask being answered or a taller box opening below the chat shortens it; what waits
  // at its bottom can grow in place (a note that an answer didn't go, say).
  useBottomOnResize(scroller, () => viewRef.current.following, toBottom, waitingList);

  // Opening the chat (it mounts per agent) and coming back from the terminal tab start at the latest.
  useLayoutEffect(() => {
    if (tab === 'chat') toBottom();
  }, [toBottom, tab]);

  // A message picked on a room's page: after the jump to the latest above, so this one wins.
  // On the terminal tab the transcript is hidden: it waits until the chat shows.
  const unfocus = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!focus || !el || !loaded || tab !== 'chat') return;
    const target = el.querySelector<HTMLElement>(`[data-msg="${CSS.escape(focus)}"]`);
    useView.getState().setFocusMessage(null);
    if (!target) return;
    // What it asks that waits on the person is folded under it: open, as that's what it's gone to for.
    for (const d of rowOf(el, focus)?.querySelectorAll<HTMLDetailsElement>('details.thread-ask') ?? [])
      d.open = true;
    target.scrollIntoView({ block: 'center' });
    lastTop.current = el.scrollTop;
    // Drawn only for it, above the first otherwise drawn: kept drawn, which following would let go.
    // One pinned above the window is drawn anyway, while it waits.
    const all = latest.current;
    const { from } = viewRef.current;
    const fromAt = from === null ? -1 : all.findIndex((m) => m.id === from);
    const at = all.findIndex((m) => m.id === focus);
    if (!focusPinned && at !== -1 && at < (fromAt === -1 ? newestShown(all.length) : fromAt))
      apply({ type: 'earlier', id: focus });
    else pin(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    el.querySelector('[data-msg].focused')?.classList.remove('focused');
    target.classList.add('focused');
    clearTimeout(unfocus.current);
    unfocus.current = setTimeout(() => target.classList.remove('focused'), FOCUS_MS);
  }, [apply, focus, focusPinned, loaded, pin, tab]);

  // Show earlier adds messages above: the ones in view stay where they were.
  const fromEnd = useRef<number | null>(null);
  const showEarlier = () => {
    const el = scroller.current;
    if (el) fromEnd.current = el.scrollHeight - el.scrollTop;
    apply({ type: 'earlier', id: listed[Math.max(0, start - SHOWN_PAGE)]?.id ?? null });
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (fromEnd.current === null || !el) return;
    el.scrollTop = el.scrollHeight - fromEnd.current;
    lastTop.current = el.scrollTop;
    fromEnd.current = null;
  }, [view.from]);
  useEffect(() => () => clearTimeout(unfocus.current), []);
  // KeepInView's scroll is the chat's own, not the person's.
  const onScrolled = useCallback((top: number) => {
    lastTop.current = top;
  }, []);

  // Esc interrupts, after a second press to confirm. While the box answers an ask, Esc stops that
  // instead, and never interrupts.
  useEffect(() => {
    if (!escArmed) return;
    const t = setTimeout(() => setEscArmed(false), 2500);
    return () => clearTimeout(t);
  }, [escArmed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (answering) {
        // Only an Esc meant for the chat: not one closing a menu, leaving another field or ending an IME's word.
        const t = e.target;
        const here =
          t === document.body || t === input.current || (t instanceof Node && scroller.current?.contains(t));
        if (e.isComposing || !here) return;
        unpinAsk();
        setEscArmed(false);
        return;
      }
      if (!busy) return;
      if (escArmed) {
        setEscArmed(false);
        void attempt(() => estate.invoke('agents.interrupt', { id: agent.id }));
      } else {
        setEscArmed(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [agent.id, busy, escArmed, answering]);

  const row = (m: ChatMessage, meta: RowMeta) => {
    const t = threading[m.id];
    const below = personAsksOf(t, asks);
    return (
      <Row
        key={m.id}
        meta={meta}
        below={below.length ? below : NO_ASKS}
        m={m}
        thread={headers.get(m.id)}
        inThread={Boolean(t?.threadIds.length)}
        waits={below.length > 0}
        details={details.get(m.id)}
        answers={t?.role === 'answers' ? answerText(t) : undefined}
      />
    );
  };

  const send = async (now = false) => {
    const text = draft.trim();
    if (!text) return;
    // Their own message is what they want to see next.
    toBottom();
    // Gone, it lets go of the box (answerAsk); taken back from the queue, it's answered here again.
    if (answering) return void sendAnswer(answering.id);
    setDraft('');
    // agents.send returns nothing, so success is marked explicitly.
    const sent = await attempt(async () => {
      await estate.invoke('agents.send', { id: agent.id, text, now });
      return true;
    });
    // It didn't go: put the text back, unless something new was typed meanwhile.
    if (!sent) setDraft((d) => d || text);
  };

  return (
    <section className="chat">
      <ChatHeader
        agent={agent}
        room={room}
        issue={issue}
        issueTime={issueTime}
        now={now}
        tab={tab}
        setTab={setTab}
        terminal={terminal}
        queued={queued.length}
        devServer={devServer}
      />

      {tab === 'terminal' && <TerminalView agent={agent} />}
      {tab === 'chat' && terminal && (
        <div className="handoff">
          {agent.name} is open in the terminal, so chat is paused. Close the terminal to chat here again; the
          conversation carries on.
        </div>
      )}

      <div className="transcript-wrap" hidden={tab !== 'chat'}>
        <div className="transcript" ref={scroller} onScroll={onScroll}>
          {messages.length === 0 && !writing && (
            <div className="empty">
              {isLead ? (
                <>
                  <p>Give the majordomo a goal.</p>
                  <p className="hint">
                    It hands the work to your agents, adding them as needed, and reports back. You can still
                    message any agent directly.
                  </p>
                </>
              ) : (
                <>
                  <p>Say hello to {agent.name}.</p>
                  <p className="hint">
                    It works in {agent.worktreePath ?? room?.path ?? 'its room'}
                    {!agent.worktreePath && room?.repos.length
                      ? `, and in its own worktrees of the attached repos (${room.repos.map(folderName).join(', ')})`
                      : ''}
                    .{' '}
                    {READ_ONLY_ENGINES.has(agent.engine)
                      ? 'It only reads: files, git and the web. It can’t change anything.'
                      : agent.permissionMode === 'auto'
                        ? 'Auto mode checks its tool calls and asks you when it can’t tell.'
                        : 'It asks before running tools.'}
                  </p>
                </>
              )}
            </div>
          )}
          {start > 0 && !pinned.rows.length && (
            <button className="link transcript-earlier" onClick={showEarlier}>
              Show earlier messages
            </button>
          )}
          {pinned.rows.map((r) =>
            r.kind === 'gap' ? (
              <button
                key={`gap-${r.from}`}
                className="link transcript-earlier"
                title="Show earlier messages"
                onClick={showEarlier}
              >
                {r.count.toLocaleString()} earlier {r.count === 1 ? 'message' : 'messages'}
              </button>
            ) : (
              row(r.message, pinnedMeta[pinnedMessages.indexOf(r.message)]!.meta)
            ),
          )}
          <KeepInView
            scroller={scroller}
            pinned={pinned.ids}
            first={shown[0]?.id}
            following={view.following}
            onScrolled={onScrolled}
          />
          {rows.map(({ message: m, meta }) => row(m, meta))}
          {writing && (
            <div className="msg-writing" role="status" aria-label={`${agent.name} is working`}>
              <span />
              <span />
              <span />
            </div>
          )}
          {permissions?.map((p) => (
            <PermissionPrompt key={p.requestId} p={p} />
          ))}
          <div className="waiting-list" ref={waitingList}>
            {waiting.map((a) =>
              isLead ? (
                <WaitingAsk
                  key={a.id}
                  ask={a}
                  asked={a.messageId !== undefined && listed.some((m) => m.id === a.messageId)}
                  answerInChat={() => {
                    pinAsk(a.id);
                    input.current?.focus();
                  }}
                />
              ) : (
                <AskAnswer key={a.id} ask={a} roomName={null} />
              ),
            )}
          </div>
        </div>
        {!view.following && (
          <button className="btn small jump-latest" onClick={toBottom}>
            Jump to latest ↓
          </button>
        )}
      </div>

      {isLead && queued.length > 0 && tab === 'chat' && (
        <div className="queue" aria-label="Queued for the majordomo">
          <div className="queue-head">
            Queued: each goes in when the majordomo finishes its reply. Ctrl+Enter stops the reply and sends
            yours now instead.
          </div>
          {queued.map((q, i) => (
            <div key={q.id} className="queue-item">
              <span className="queue-from">
                {queueLabels[i]}
                {q.answering && (
                  <span className="queue-answering"> answering {askText(q.answering) ?? 'a question'}</span>
                )}
                {!q.answering && q.inThread && (
                  <span className="queue-answering">
                    {' '}
                    in {threads.find((s) => s.thread.id === q.inThread)?.thread.title ?? 'a thread'}
                  </span>
                )}
              </span>
              {q.from ? (
                <span className="queue-text queue-preview" title={summaryLine(q.text, 1000)}>
                  {summaryLine(q.text)}
                </span>
              ) : (
                <span className="queue-text">{q.text}</span>
              )}
              {!q.from && (
                <button
                  className="icon"
                  aria-label="Take it back to edit"
                  title={
                    q.answering && asks.has(q.answering) && !answersInWords(asks.get(q.answering)!)
                      ? 'Take it back to edit in Needs-you'
                      : 'Take it back to edit'
                  }
                  onClick={() =>
                    void attempt(async () => {
                      const here = await takeBack(
                        agent.id,
                        q,
                        q.answering ? asks.get(q.answering) : undefined,
                        { inChat: true },
                      );
                      if (here) input.current?.focus();
                    })
                  }
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {answering && tab === 'chat' && !terminal && (
        <div className="queue answering" aria-label="Answering a question">
          <div className="queue-item">
            <span className="queue-from">
              You<span className="queue-answering"> answering</span>
            </span>
            <span className="queue-text queue-preview" title={askLine(answering)}>
              {summaryLine(askLine(answering))}
            </span>
            <button
              className="icon"
              aria-label="Stop answering it"
              title="Stop answering it here (Esc). What you typed stays with it."
              onClick={unpinAsk}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      <footer className="composer" hidden={tab !== 'chat' || Boolean(terminal)}>
        {escArmed && <div className="esc-hint">Press Esc again to interrupt</div>}
        <textarea
          ref={input}
          value={draft}
          aria-label={answering ? `Your answer: ${askLine(answering)}` : undefined}
          placeholder={
            answering
              ? 'Your answer… (Enter sends it, Esc stops answering)'
              : replying && isLead
                ? 'Replying: Enter queues · Ctrl+Enter sends now'
                : `Message ${agent.name}…`
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            const how = sendKey({
              key: e.key,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              isComposing: e.nativeEvent.isComposing,
            });
            if (how) {
              e.preventDefault();
              void send(how === 'now');
            }
          }}
          rows={1}
        />
        <button className="btn primary" onClick={() => void send()} disabled={!draft.trim()}>
          Send
        </button>
      </footer>
    </section>
  );
}
