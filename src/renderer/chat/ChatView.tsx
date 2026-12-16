import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Agent, ChatMessage, Decision, IssueRef, QueuedMessage, Room } from '../../shared/models';
import { APP_SENDER } from '../../shared/models';
import { READ_ONLY_ENGINES } from '../../shared/agent-events';
import { useTimeNow } from '../issue-time';
import { useAgents } from '../store/agents';
import { QuestionCard } from '../needs-you/NeedsYouView';
import { useNeedsYou } from '../store/needs-you';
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
import { Report, summaryLine } from './report';
import { senderLabel } from '../../shared/senders';
import { noteText } from '../../shared/notes';
import { repliedInMajordomosChat, repliedInWorkersChat } from '../../shared/replied';
import { useShallow } from 'zustand/react/shallow';
import { sendKey } from './composer-keys';
import { cardDraftKey, useDrafts } from '../store/drafts';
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
} from './transcript';
import { DEV_SCRIPT_NAME } from '../../shared/dev-servers';

const NO_MESSAGES: ChatMessage[] = [];
const NO_QUEUE: QueuedMessage[] = [];
const NO_ROOMS: Room[] = [];

/** A path's last folder, on either platform's separators. */
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Within this many pixels of the end, the transcript counts as at the bottom and follows new output. */
const NEAR_BOTTOM = 40;

/** How long a message shown from a room's page stays highlighted. */
const FOCUS_MS = 2000;

/**
 * Memoised: the chat re-renders on each new message, status or prompt, and old messages don't change.
 * `about`: the rooms this is the majordomo's latest message about. `asks`: the rooms
 * (null: none) it asks an open decision for. `answers`: for the person's answer from
 * Needs-you, the decision's question and room, open or since closed (until it's looked up, null).
 */
const Message = memo(function Message({
  m,
  about,
  asks,
  answers,
}: {
  m: ChatMessage;
  about?: string[];
  asks?: Array<string | null>;
  answers?: string | null;
}) {
  // A string or undefined, so the message re-renders only when its report's room changes.
  const fromRoom = useAgents((s) => reportRoom(m.body, s.agents));
  const room = m.body.type === 'assistant' ? m.body.roomId : fromRoom;
  if (answers !== undefined) {
    return (
      <div className="msg-answer">
        <div className="msg-answer-to">{answers ? `Answering: ${answers}` : 'Answered from Needs-you'}</div>
        <MessageBody m={m} />
      </div>
    );
  }
  if (!about?.length && !asks?.length && !room) return <MessageBody m={m} jumpable />;
  // A report on its room's tab has its sender's name beside the tab.
  const nameBeside = Boolean(fromRoom);
  return (
    <div className="msg-about" data-msg={m.id}>
      <RoomChips
        room={room}
        latest={about}
        asks={asks}
        sender={nameBeside ? <Sender b={m.body} /> : undefined}
      />
      <MessageBody m={m} nameBeside={nameBeside} />
    </div>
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

/** A decision's question, with its room as named now (else as it was). */
function decisionLine(d: Pick<Decision, 'question' | 'room'>, rooms: Room[]): string {
  if (!d.room) return d.question;
  return `${d.question} · ${rooms.find((r) => r.id === d.room!.id)?.name ?? d.room.name}`;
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
          {noteText(b)}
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
  const allWaiting = useNeedsYou((s) => s.items);
  const openDecisions = useNeedsYou((s) => s.openDecisions);
  const openCards = useNeedsYou((s) => s.openCards);
  const questions = allWaiting.flatMap((i) => (i.agentId === agent.id && i.kind === 'question' ? [i] : []));
  // Its own questions whose prompt is gone: no longer among `permissions`.
  const late = allWaiting.flatMap((i) =>
    i.agentId === agent.id && i.kind === 'permission' && i.late ? [i] : [],
  );
  const rooms = useRooms((s) => s.rooms);
  const room = rooms.find((r) => r.id === agent.roomId);
  const isLead = agent.role === 'lead';
  const terminal = useAppState((s) => s.terminals.find((t) => t.agentId === agent.id));
  // Its dev script, which the menu's Start dev server runs: its other processes don't count.
  const devServer = useAppState((s) =>
    s.devServers.some((d) => d.agentId === agent.id && d.name === DEV_SCRIPT_NAME),
  );
  const [tab, setTab] = useState<'chat' | 'terminal'>(terminal ? 'terminal' : 'chat');
  const draft = useDrafts((s) => s.drafts[agent.id] ?? '');
  const setDraftText = useDrafts((s) => s.setDraft);
  const setDraft = (next: string | ((d: string) => string)) =>
    setDraftText(
      agent.id,
      typeof next === 'function' ? next(useDrafts.getState().drafts[agent.id] ?? '') : next,
    );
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
  const issueTime = issue ? issueTimes.find((t) => t.issue.id === issue.id) : undefined;
  const now = useTimeNow(issueTimes);
  const [escArmed, setEscArmed] = useState(false);
  const roomMessages = useRooms((s) => (isLead ? s.messages : null));
  const aboutRooms = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const r of Object.values(roomMessages ?? {}))
      by.set(r.messageId, [...(by.get(r.messageId) ?? []), r.roomId]);
    return by;
  }, [roomMessages]);
  const asking = useMemo(() => {
    const by = new Map<string, Array<string | null>>();
    for (const i of allWaiting)
      if (i.kind === 'decision' && i.agentId === agent.id && i.messageId)
        by.set(i.messageId, [...(by.get(i.messageId) ?? []), i.room?.id ?? null]);
    return by;
  }, [allWaiting, agent.id]);
  const links = useChat((s) => s.links[agent.id]);
  // The decision each of the person's answers from Needs-you was to.
  const answersOf = useMemo(
    () =>
      new Map(
        links?.links.flatMap((l) =>
          l.role === 'answers' && l.decisionId ? [[l.messageId, l.decisionId] as const] : [],
        ),
      ),
    [links],
  );
  // All they answered here (sent or queued), open or since closed.
  const answered = useMemo(
    () => [...answersOf.values(), ...queued.flatMap((q) => (q.answering ? [q.answering] : []))],
    [answersOf, queued],
  );
  const asked = useNeedsYou((s) => s.asked);
  const lookUp = useNeedsYou((s) => s.lookUp);
  const answering = useMemo(() => {
    const by = new Map<string, string>();
    for (const id of answered) {
      const d = openDecisions.get(id) ?? asked[id];
      if (d) by.set(id, decisionLine(d, rooms));
    }
    return by;
  }, [openDecisions, answered, asked, rooms]);
  useEffect(() => {
    lookUp(answered.filter((id) => !openDecisions.has(id)));
  }, [answered, openDecisions, lookUp]);
  const replied = useMemo(() => {
    if (!isLead) return repliedInWorkersChat(messages);
    if (!links) return undefined;
    const said = repliedInMajordomosChat(messages, links, openDecisions);
    // A decision back in Needs-you waits on them again, though they replied: marked, so not greyed.
    for (const id of asking.keys()) said.delete(id);
    return said;
  }, [isLead, messages, links, openDecisions, asking]);
  const focus = useView((s) => (isLead ? s.focusMessage : null));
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
  const fromAt = view.from === null ? -1 : messages.findIndex((m) => m.id === view.from);
  const drawnFrom = fromAt === -1 ? newestShown(messages.length) : fromAt;
  const loaded = useChat((s) => Boolean(s.loaded[agent.id]));
  // A message picked on a room's page among the earlier ones: drawn from it in the render the jump
  // below runs after, so it finds it, then stops following there.
  const focusAt = focus ? messages.findIndex((m) => m.id === focus) : -1;
  const start = firstDrawn(drawnFrom, focusAt, loaded && tab === 'chat');
  const shown = useMemo(() => (start ? messages.slice(start) : messages), [messages, start]);
  const rows = useTranscriptMeta(shown, replied);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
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
  const latest = useRef(messages);
  useLayoutEffect(() => {
    latest.current = messages;
  }, [messages]);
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
  }, [pin, toBottom, messages.length, start, writing, permissions?.length, questions.length, late.length]);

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
    target.scrollIntoView({ block: 'center' });
    lastTop.current = el.scrollTop;
    // Drawn only for it, above the first otherwise drawn: kept drawn, which following would let go.
    const all = latest.current;
    const { from } = viewRef.current;
    const fromAt = from === null ? -1 : all.findIndex((m) => m.id === from);
    const at = all.findIndex((m) => m.id === focus);
    if (at !== -1 && at < (fromAt === -1 ? newestShown(all.length) : fromAt))
      apply({ type: 'earlier', id: focus });
    else pin(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    el.querySelector('[data-msg].focused')?.classList.remove('focused');
    target.classList.add('focused');
    clearTimeout(unfocus.current);
    unfocus.current = setTimeout(() => target.classList.remove('focused'), FOCUS_MS);
  }, [apply, focus, loaded, pin, tab]);

  // Show earlier adds messages above: the ones in view stay where they were.
  const fromEnd = useRef<number | null>(null);
  const showEarlier = () => {
    const el = scroller.current;
    if (el) fromEnd.current = el.scrollHeight - el.scrollTop;
    apply({ type: 'earlier', id: messages[Math.max(0, start - SHOWN_PAGE)]?.id ?? null });
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (fromEnd.current === null || !el) return;
    el.scrollTop = el.scrollHeight - fromEnd.current;
    lastTop.current = el.scrollTop;
    fromEnd.current = null;
  }, [view.from]);
  useEffect(() => () => clearTimeout(unfocus.current), []);

  // Esc interrupts, after a second press to confirm.
  useEffect(() => {
    if (!escArmed) return;
    const t = setTimeout(() => setEscArmed(false), 2500);
    return () => clearTimeout(t);
  }, [escArmed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !busy) return;
      if (escArmed) {
        setEscArmed(false);
        void attempt(() => estate.invoke('agents.interrupt', { id: agent.id }));
      } else {
        setEscArmed(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [agent.id, busy, escArmed]);

  const send = async (now = false) => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    // Their own message is what they want to see next.
    toBottom();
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
          {start > 0 && (
            <button className="link transcript-earlier" onClick={showEarlier}>
              Show earlier messages
            </button>
          )}
          {rows.map(({ message: m, meta }) => (
            <TranscriptRow key={m.id} meta={meta}>
              <Message
                m={m}
                about={aboutRooms.get(m.id)}
                asks={asking.get(m.id)}
                answers={answersOf.has(m.id) ? (answering.get(answersOf.get(m.id)!) ?? null) : undefined}
              />
            </TranscriptRow>
          ))}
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
          {late.map((q) => (
            <PermissionPrompt key={q.id} p={q} lateId={q.id} />
          ))}
          {questions.map((q) => (
            <QuestionCard key={q.id} item={q} />
          ))}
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
                  <span className="queue-answering">
                    {' '}
                    answering {answering.get(q.answering) ?? 'a card from Needs-you'}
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
                    q.answering && openCards.has(q.answering)
                      ? 'Take it back to edit in Needs-you'
                      : 'Take it back to edit'
                  }
                  onClick={() =>
                    void attempt(async () => {
                      const text = await estate.invoke('agents.unqueue', { id: agent.id, queuedId: q.id });
                      // An answer goes back to its open card's box, so it's still sent as the answer.
                      if (q.answering && openCards.has(q.answering)) {
                        const key = cardDraftKey(q.answering);
                        const d = useDrafts.getState().drafts[key];
                        setDraftText(key, d ? `${text}\n${d}` : text);
                        useView.getState().show('needs-you');
                        return;
                      }
                      setDraft((d) =>
                        d
                          ? `${text}
${d}`
                          : text,
                      );
                      input.current?.focus();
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

      <footer className="composer" hidden={tab !== 'chat' || Boolean(terminal)}>
        {escArmed && <div className="esc-hint">Press Esc again to interrupt</div>}
        <textarea
          ref={input}
          value={draft}
          placeholder={
            replying && isLead ? 'Replying: Enter queues · Ctrl+Enter sends now' : `Message ${agent.name}…`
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
