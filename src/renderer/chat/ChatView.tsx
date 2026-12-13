import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PermissionMode } from '../../shared/agent-events';
import type { Agent, ChatMessage, Decision, IssueRef, QueuedMessage, Room } from '../../shared/models';
import { APP_SENDER } from '../../shared/models';
import { formatMs, IssueLink, issueMs, useTimeNow } from '../issue-time';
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
import { archiveAgent, freshSession } from './agent-actions';
import { switchDevServer } from '../rooms/RunningPanel';
import { Report, summaryLine } from './report';
import { senderLabel } from '../../shared/senders';
import { noteText } from '../../shared/notes';
import { useShallow } from 'zustand/react/shallow';
import { sendKey } from './composer-keys';
import { decisionDraftKey, useDrafts } from '../store/drafts';
import {
  BUSY_STATUSES,
  ENGINE_LABEL,
  PERMISSION_LABEL,
  permissionLabel,
  permissionTitle,
  STATUS_LABEL,
} from '../status';
import { lab, labAny, labNameClass, r5Danger } from '../lab/flags';
import { LabChatHeader } from '../lab/ChatHeader';
import { LabSidebarToggle } from '../lab/Sidebar';
import { glyph } from '../lab/icons';
import { LabRow, useLabTranscript } from '../lab/transcript';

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
 * Memoised: while a reply streams the chat re-renders often, and old messages don't change.
 * `about`: the rooms this is the majordomo's latest message about. `asks`: the rooms
 * (null: none) it asks an open decision for. `answers`: for the person's answer from
 * Needs-you, the decision's question and room, open or since closed (until it's looked up, none).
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
  answers?: string;
}) {
  // A string or undefined, so the message re-renders only when its report's room changes.
  const fromRoom = useAgents((s) => reportRoom(m.body, s.agents));
  const room = m.body.type === 'assistant' ? m.body.roomId : fromRoom;
  if (m.body.type === 'user' && !m.body.from && m.body.answering) {
    return (
      <div className="msg-answer">
        <div className="msg-answer-to">{answers ? `Answering: ${answers}` : 'Answered from Needs-you'}</div>
        <MessageBody m={m} />
      </div>
    );
  }
  if (!about?.length && !asks?.length && !room) return <MessageBody m={m} jumpable />;
  // Round six (r6-name-tab): a report on its room's tab has its sender's name beside the tab.
  const nameBeside = Boolean(fromRoom) && lab('r6-name-tab');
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

/** Who sent a report, as its name line reads, and the ME-93 lab's colour for them. */
function useSender(b: ChatMessage['body']): { label: string; nameClass: string | undefined } {
  // Only messages labelled with rooms follow them, so a room change doesn't re-render every message.
  const rooms = useRooms((s) =>
    b.type === 'user' && (b.fromAgentIds?.length || b.fromRoomIds?.length) ? s.rooms : NO_ROOMS,
  );
  // A string, so a message re-renders only when its own label changes, not on every agent's status.
  const label = useAgents((s) => {
    if (b.type !== 'user' || !b.from) return '';
    // Its room is on its tab instead (r5-report-tab), so the name line leaves it out.
    const tabbed = reportRoom(b, s.agents) !== undefined;
    return senderLabel(
      b.from,
      b.fromAgentIds,
      s.agents,
      tabbed ? NO_ROOMS : rooms,
      tabbed ? undefined : b.fromRoomIds,
    );
  });
  // The ME-93 lab's name colour. The app's own notices get none, even about a worker; the
  // majordomo's messages carry no ids, so only its name tells them apart.
  const nameRole = useAgents((s) => {
    if (!lab('r2-names') || b.type !== 'user' || !b.from || b.from === APP_SENDER) return null;
    if (b.fromAgentIds?.length) return 'worker';
    return s.agents.some((a) => a.role === 'lead' && a.name === b.from) ? 'lead' : null;
  });
  return { label, nameClass: labNameClass(nameRole) };
}

/** Round six (r6-name-tab): the sender's name beside its report's tab. */
function Sender({ b }: { b: ChatMessage['body'] }) {
  const { label, nameClass } = useSender(b);
  return <span className={`lab-tab-aside lab-tab-name ${nameClass ?? ''}`}>{label}</span>;
}

/**
 * ME-93 lab, round five (r5-report-tab): the one room a report is from, which goes on
 * its file tab as the majordomo's rooms do, rather than in its name line. None when
 * it's from several rooms or none, or the flag is off.
 */
function reportRoom(b: ChatMessage['body'], agents: Agent[]): string | undefined {
  if (!lab('r5-report-tab') || b.type !== 'user' || !b.from) return undefined;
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
 * `nameBeside`: its sender's name is beside its tab (r6-name-tab), so not in it.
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
  const streaming = useChat((s) => s.streaming[agent.id] ?? '');
  const permissions = useChat((s) => s.permissions[agent.id]);
  const allWaiting = useNeedsYou((s) => s.items);
  const questions = allWaiting.flatMap((i) => (i.agentId === agent.id && i.kind === 'question' ? [i] : []));
  const rooms = useRooms((s) => s.rooms);
  const room = rooms.find((r) => r.id === agent.roomId);
  const isLead = agent.role === 'lead';
  const terminal = useAppState((s) => s.terminals.find((t) => t.agentId === agent.id));
  const devServer = useAppState((s) => s.devServers.some((d) => d.agentId === agent.id));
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
  // The decisions the person's answers here (sent or queued) were to, open or since closed.
  const answered = useMemo(
    () => [
      ...messages.flatMap((m) => (m.body.type === 'user' && m.body.answering ? [m.body.answering] : [])),
      ...queued.flatMap((q) => (q.answering ? [q.answering] : [])),
    ],
    [messages, queued],
  );
  const openDecisions = useMemo(() => {
    const open = new Map<string, Decision>();
    for (const i of allWaiting) if (i.kind === 'decision') open.set(i.id, i);
    return open;
  }, [allWaiting]);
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
  const labMeta = useLabTranscript(agent, messages, queued, allWaiting, asking, answered);
  const focus = useView((s) => (isLead ? s.focusMessage : null));
  const loaded = useChat((s) => Boolean(s.loaded[agent.id]));
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = BUSY_STATUSES.includes(agent.status);
  // Waiting on background work counts as busy (Interrupt stops it), but a message starts a turn at once.
  const replying = busy && agent.status !== 'waiting_background';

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

  // Follows new output only while the person is at the bottom: scrolled up, they stay where they are.
  // The ref decides (scroll handlers read it at once); the state only shows the jump button.
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const pin = useCallback((value: boolean) => {
    if (atBottomRef.current === value) return;
    atBottomRef.current = value;
    setAtBottom(value);
  }, []);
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
  // NEAR_BOTTOM, and counting that as the bottom would let the next streamed chunk pull them back.
  // Content shrinking clamps the scroll up too, but always to the very end, which still counts.
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const up = el.scrollTop < lastTop.current;
    lastTop.current = el.scrollTop;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap <= 1) pin(true);
    else if (up) pin(false);
    else if (gap <= NEAR_BOTTOM) pin(true);
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!atBottomRef.current || !el) return;
    // Scrolled up since, though its scroll event hasn't come yet: leave them there.
    if (el.scrollTop < lastTop.current && el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
      lastTop.current = el.scrollTop;
      pin(false);
      return;
    }
    toBottom();
  }, [pin, toBottom, messages.length, streaming, permissions?.length, questions.length]);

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
    pin(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    el.querySelector('[data-msg].focused')?.classList.remove('focused');
    target.classList.add('focused');
    clearTimeout(unfocus.current);
    unfocus.current = setTimeout(() => target.classList.remove('focused'), FOCUS_MS);
  }, [focus, loaded, pin, tab]);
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
      {labAny('header-menu', 'header-toggle') ? (
        <LabChatHeader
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
      ) : (
        <>
          <header className="chat-header">
            <LabSidebarToggle />
            <div>
              <h2 className={labNameClass(agent.role)}>{agent.name}</h2>
              <div className="chat-sub">
                {isLead ? 'Hands your goals to the agents and reports back' : (room?.name ?? 'Unknown room')}
                {agent.engine !== 'claude' && (
                  <>
                    {' · '}
                    <span className="engine-tag">{ENGINE_LABEL[agent.engine]}</span>
                  </>
                )}
                {agent.branch && (
                  <>
                    {' · '}
                    <code className="branch" title={agent.worktreePath ?? undefined}>
                      {agent.branch}
                    </code>
                  </>
                )}
                {agent.repoWorktrees.length > 0 && (
                  <>
                    {' · '}
                    <span
                      title={agent.repoWorktrees
                        .map((w) => `${w.path}\n  a worktree of ${w.repo}`)
                        .join('\n')}
                    >
                      {agent.repoWorktrees.length} repo{' '}
                      {agent.repoWorktrees.length === 1 ? 'worktree' : 'worktrees'}
                    </span>
                  </>
                )}
                {' · '}
                <span className={`status status-${agent.status}`}>
                  {terminal ? 'In the terminal' : STATUS_LABEL[agent.status]}
                </span>
              </div>
            </div>
            <div className="chat-actions">
              <select
                className="mode-select"
                aria-label="Permissions"
                title={permissionTitle(agent.permissionMode, 'How it asks before using tools')}
                value={agent.permissionMode}
                onChange={(e) =>
                  void attempt(() =>
                    estate.invoke('agents.setPermissionMode', {
                      id: agent.id,
                      mode: e.target.value as PermissionMode,
                    }),
                  )
                }
              >
                {(Object.keys(PERMISSION_LABEL) as PermissionMode[]).map((m) => (
                  <option key={m} value={m}>
                    {permissionLabel(m)}
                  </option>
                ))}
              </select>
              {busy && !terminal && (
                <button
                  className="btn"
                  data-intent={r5Danger()}
                  onClick={() => void attempt(() => estate.invoke('agents.interrupt', { id: agent.id }))}
                >
                  Interrupt
                </button>
              )}
              {isLead && (
                <button
                  className="btn"
                  onClick={() => void freshSession(agent)}
                  disabled={busy || queued.length > 0}
                  title={
                    busy || queued.length > 0
                      ? 'Wait for it to finish replying (and its queue to empty), or interrupt it'
                      : 'Start it on a fresh session, with a summary of the work under way'
                  }
                >
                  New session
                </button>
              )}
              {!isLead && agent.worktreePath && !devServer && (
                <button
                  className="btn"
                  onClick={() => void switchDevServer(agent.id)}
                  title={`Run the room's dev server from ${agent.name}'s worktree, on the room's port`}
                >
                  Start dev server
                </button>
              )}
              {!isLead && (
                <button
                  className="btn"
                  data-intent={r5Danger()}
                  onClick={() => void archiveAgent(agent)}
                  disabled={Boolean(terminal) || busy}
                  title={busy ? 'Wait for it to finish, or interrupt it, to archive it' : undefined}
                >
                  Archive
                </button>
              )}
            </div>
          </header>

          {issue && (
            <div className="issue-bar">
              <span className="issue-bar-label">On</span>
              <IssueLink issue={issue} />
              {issueTime && (
                <span className="issue-bar-time" title="Time kept for this issue, not yet logged">
                  {issueTime.growing ? '● ' : ''}
                  {formatMs(issueMs(issueTime, Math.max(now, issueTime.asOf)))}
                </span>
              )}
            </div>
          )}

          <nav className="tabs" role="tablist" hidden={isLead}>
            <button
              role="tab"
              aria-selected={tab === 'chat'}
              className={tab === 'chat' ? 'on' : ''}
              onClick={() => setTab('chat')}
            >
              Chat
            </button>
            <button
              role="tab"
              aria-selected={tab === 'terminal'}
              className={tab === 'terminal' ? 'on' : ''}
              onClick={() => setTab('terminal')}
            >
              Terminal{terminal ? ' ●' : ''}
            </button>
            {terminal && (
              <button
                className="btn small tab-action"
                data-intent={r5Danger()}
                onClick={() => {
                  void attempt(() => estate.invoke('terminal.close', { id: terminal.id }));
                  setTab('chat');
                }}
              >
                Close terminal
              </button>
            )}
          </nav>
        </>
      )}

      {tab === 'terminal' && <TerminalView agent={agent} />}
      {tab === 'chat' && terminal && (
        <div className="handoff">
          {agent.name} is open in the terminal, so chat is paused. Close the terminal to chat here again; the
          conversation carries on.
        </div>
      )}

      <div className="transcript-wrap" hidden={tab !== 'chat'}>
        <div className="transcript" ref={scroller} onScroll={onScroll}>
          {messages.length === 0 && !streaming && (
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
                    {agent.permissionMode === 'auto'
                      ? 'Auto mode checks its tool calls and asks you when it can’t tell.'
                      : 'It asks before running tools.'}
                  </p>
                </>
              )}
            </div>
          )}
          {messages.map((m) => {
            const message = (
              <Message
                key={m.id}
                m={m}
                about={aboutRooms.get(m.id)}
                asks={asking.get(m.id)}
                answers={
                  m.body.type === 'user' && m.body.answering ? answering.get(m.body.answering) : undefined
                }
              />
            );
            const meta = labMeta?.get(m.id);
            return meta ? (
              <LabRow key={m.id} meta={meta}>
                {message}
              </LabRow>
            ) : (
              message
            );
          })}
          {streaming && (
            <div className="msg msg-assistant msg-streaming">
              <Markdown text={streaming} />
            </div>
          )}
          {permissions?.map((p) => (
            <PermissionPrompt key={p.requestId} p={p} />
          ))}
          {questions.map((q) => (
            <QuestionCard key={q.id} item={q} />
          ))}
        </div>
        {!atBottom && (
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
                    answering {answering.get(q.answering) ?? 'a decision from Needs-you'}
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
                    q.answering && openDecisions.has(q.answering)
                      ? 'Take it back to edit in Needs-you'
                      : 'Take it back to edit'
                  }
                  onClick={() =>
                    void attempt(async () => {
                      const text = await estate.invoke('agents.unqueue', { id: agent.id, queuedId: q.id });
                      // An answer goes back to its open decision's box, so it's still sent as the answer.
                      if (q.answering && openDecisions.has(q.answering)) {
                        const key = decisionDraftKey(q.answering);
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
                  {glyph('close', '×')}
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
            lab('composer')
              ? replying && isLead
                ? 'Replying: Enter queues · Ctrl+Enter sends now'
                : `Message ${agent.name}…`
              : replying && isLead
                ? 'It’s replying: Enter queues your message, Ctrl+Enter stops the reply and sends it now (Shift+Enter for a new line)'
                : replying
                  ? 'Steer it while it works… (Enter to send, Shift+Enter for a new line)'
                  : `Message ${agent.name}… (Enter to send, Shift+Enter for a new line)`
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
          rows={lab('composer') ? 1 : 3}
        />
        <button className="btn primary" onClick={() => void send()} disabled={!draft.trim()}>
          Send
        </button>
      </footer>
    </section>
  );
}
