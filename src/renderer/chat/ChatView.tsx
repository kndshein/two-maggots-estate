import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PermissionMode } from '../../shared/agent-events';
import type { Agent, ChatMessage, IssueRef, QueuedMessage, Room } from '../../shared/models';
import { formatMs, IssueLink, issueMs, useTimeNow } from '../TimeStrip';
import { useAgents } from '../store/agents';
import { QuestionCard } from '../needs-you/NeedsYouView';
import { useNeedsYou } from '../store/needs-you';
import { attempt, useAppState } from '../store/app';
import { loadTranscript } from '../store/bridge';
import { useChat } from '../store/chat';
import { useRooms } from '../store/rooms';
import { estate } from '../estate';
import { PermissionPrompt } from './PermissionPrompt';
import { TerminalView } from './TerminalView';
import { ToolCard } from './ToolCard';
import { Markdown } from './Markdown';
import { archiveAgent, IGNORED_NOTE } from './agent-actions';
import { Report, summaryLine } from './report';
import { senderLabel } from '../../shared/senders';
import { useShallow } from 'zustand/react/shallow';
import { sendKey } from './composer-keys';
import { useDrafts } from '../store/drafts';
import { BUSY_STATUSES, ENGINE_LABEL, STATUS_LABEL } from '../status';

const NO_MESSAGES: ChatMessage[] = [];
const NO_QUEUE: QueuedMessage[] = [];
const NO_ROOMS: Room[] = [];

/** Within this many pixels of the end, the transcript counts as at the bottom and follows new output. */
const NEAR_BOTTOM = 40;

const MODE_LABEL: Record<PermissionMode, string> = {
  auto: 'Auto (a classifier approves)',
  default: 'Ask before every tool',
  acceptEdits: 'Accept file edits',
  plan: 'Plan only (no changes)',
};

/** Git doesn't list ignored files as changes, but removing the worktree deletes them too. */
/** Moves the agent to another room, asking first (and again if its worktree has uncommitted changes). */
async function moveAgent(agent: Agent, from: Room | undefined, to: Room): Promise<void> {
  const files = await attempt(() => estate.invoke('agents.uncommitted', { id: agent.id }));
  if (files === undefined) return;
  const branch = agent.branch ? ` Its branch ${agent.branch} stays in ${from?.name ?? 'the old repo'}.` : '';
  const fresh = `It starts a fresh session in ${to.name}, with a recap of this chat.`;
  let discardChanges = false;
  if (files.length > 0) {
    const list = files.slice(0, 8).join('\n') + (files.length > 8 ? `\n…and ${files.length - 8} more` : '');
    const ok = window.confirm(
      `${agent.name}'s worktree has uncommitted changes:\n\n${list}\n\nMove it to ${to.name} anyway? These changes are deleted.${branch} ${fresh}${IGNORED_NOTE}`,
    );
    if (!ok) return;
    discardChanges = true;
  } else if (
    !window.confirm(
      `Move ${agent.name} to ${to.name}? ${fresh}${branch}${agent.worktreePath ? IGNORED_NOTE : ''}`,
    )
  ) {
    return;
  }
  await attempt(() => estate.invoke('agents.move', { id: agent.id, roomId: to.id, discardChanges }));
}

/** Memoised: while a reply streams the chat re-renders often, and old messages don't change. */
const Message = memo(function Message({ m }: { m: ChatMessage }) {
  const b = m.body;
  const select = useAgents((s) => s.select);
  const linked = useAgents((s) =>
    b.type === 'note' && b.agentId ? s.agents.find((a) => a.id === b.agentId) : undefined,
  );
  // Only messages labelled with rooms follow them, so a room change doesn't re-render every message.
  const rooms = useRooms((s) => (b.type === 'user' && b.fromAgentIds?.length ? s.rooms : NO_ROOMS));
  // A string, so a message re-renders only when its own label changes, not on every agent's status.
  const label = useAgents((s) =>
    b.type === 'user' && b.from ? senderLabel(b.from, b.fromAgentIds, s.agents, rooms) : '',
  );
  switch (b.type) {
    case 'user':
      if (b.from) return <Report from={label} text={b.text} />;
      return (
        <div className="msg msg-user">
          <Markdown text={b.text} />
        </div>
      );
    case 'note':
      return (
        <div className="msg-note">
          {b.text}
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
        <div className="msg msg-assistant">
          <Markdown text={b.text} />
        </div>
      );
    case 'tool':
      return <ToolCard body={b} />;
    case 'turn_end':
      if (b.result === 'interrupted') return <div className="msg-note">Interrupted</div>;
      if (b.result === 'error')
        return <div className="msg-note msg-error">{b.text ?? 'The turn ended with an error.'}</div>;
      return <div className="turn-rule" aria-hidden />;
    case 'error':
      return <div className="msg-note msg-error">{b.message}</div>;
  }
});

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
      queued.map((q) => (q.from ? senderLabel(q.from, q.fromAgentIds, s.agents, rooms) : 'You')),
    ),
  );
  const issue = useAgentIssue(agent);
  const issueTimes = useAppState((s) => s.issueTimes);
  const issueTime = issue ? issueTimes.find((t) => t.issue.id === issue.id) : undefined;
  const now = useTimeNow(issueTimes);
  const [escArmed, setEscArmed] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = BUSY_STATUSES.includes(agent.status);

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
      <header className="chat-header">
        <div>
          <h2>{agent.name}</h2>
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
            {' · '}
            <span className={`status status-${agent.status}`}>
              {terminal ? 'In the terminal' : STATUS_LABEL[agent.status]}
            </span>
          </div>
        </div>
        <div className="chat-actions">
          {!isLead && (
            <select
              className="mode-select"
              aria-label="Room"
              title={busy || terminal ? 'Wait for it to finish to move it' : 'Move it to another room'}
              value={agent.roomId ?? ''}
              disabled={busy || Boolean(terminal)}
              onChange={(e) => {
                const to = rooms.find((r) => r.id === e.target.value);
                if (to) void moveAgent(agent, room, to);
              }}
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.id === agent.roomId ? `In ${r.name}` : `Move to ${r.name}`}
                </option>
              ))}
            </select>
          )}
          <select
            className="mode-select"
            aria-label="Permissions"
            title="How it asks before using tools"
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
            {(Object.keys(MODE_LABEL) as PermissionMode[]).map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
          {busy && !terminal && (
            <button
              className="btn"
              onClick={() => void attempt(() => estate.invoke('agents.interrupt', { id: agent.id }))}
            >
              Interrupt
            </button>
          )}
          {!isLead && (
            <button
              className="btn"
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
            onClick={() => {
              void attempt(() => estate.invoke('terminal.close', { id: terminal.id }));
              setTab('chat');
            }}
          >
            Close terminal
          </button>
        )}
      </nav>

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
                    It hands the work to your agents, moving or adding them as needed, and reports back. You
                    can still message any agent directly.
                  </p>
                </>
              ) : (
                <>
                  <p>Say hello to {agent.name}.</p>
                  <p className="hint">
                    It works in {agent.worktreePath ?? room?.path ?? 'its room'}.{' '}
                    {agent.permissionMode === 'auto'
                      ? 'Auto mode checks its tool calls and asks you when it can’t tell.'
                      : 'It asks before running tools.'}
                  </p>
                </>
              )}
            </div>
          )}
          {messages.map((m) => (
            <Message key={m.id} m={m} />
          ))}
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
              <span className="queue-from">{queueLabels[i]}</span>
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
                  title="Take it back to edit"
                  onClick={() =>
                    void attempt(async () => {
                      const text = await estate.invoke('agents.unqueue', { id: agent.id, queuedId: q.id });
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
                  ×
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
            busy && isLead
              ? 'It’s replying: Enter queues your message, Ctrl+Enter stops the reply and sends it now (Shift+Enter for a new line)'
              : busy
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
          rows={3}
        />
        <button className="btn primary" onClick={() => void send()} disabled={!draft.trim()}>
          Send
        </button>
      </footer>
    </section>
  );
}
