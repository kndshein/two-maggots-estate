import { useEffect, useRef, useState } from 'react';
import type { PermissionMode } from '../../shared/agent-events';
import type { Agent, ChatMessage } from '../../shared/models';
import { attempt, useAppState } from '../store/app';
import { loadTranscript } from '../store/bridge';
import { useChat } from '../store/chat';
import { useRooms } from '../store/rooms';
import { twerk } from '../twerk';
import { PermissionPrompt } from './PermissionPrompt';
import { TerminalView } from './TerminalView';
import { ToolCard } from './ToolCard';
import { BUSY_STATUSES, STATUS_LABEL } from '../status';

const NO_MESSAGES: ChatMessage[] = [];

const MODE_LABEL: Record<PermissionMode, string> = {
  default: 'Ask before every tool',
  acceptEdits: 'Accept file edits',
  plan: 'Plan only (no changes)',
};

/** Archives the agent, asking first if its worktree has uncommitted changes. */
async function archiveAgent(agent: Agent): Promise<void> {
  const files = await attempt(() => twerk.invoke('agents.uncommitted', { id: agent.id }));
  if (files === undefined) return;
  let discardChanges = false;
  if (files.length > 0) {
    const list = files.slice(0, 8).join('\n') + (files.length > 8 ? `\n…and ${files.length - 8} more` : '');
    const ok = window.confirm(
      `${agent.name}'s worktree has uncommitted changes:\n\n${list}\n\nArchive anyway? The worktree and these changes are deleted. Its branch ${agent.branch ?? ''} and any commits on it are kept.`,
    );
    if (!ok) return;
    discardChanges = true;
  } else if (
    !window.confirm(
      `Archive ${agent.name}? Its chat is kept${agent.branch ? ` and its branch ${agent.branch} stays` : ''}.`,
    )
  ) {
    return;
  }
  await attempt(() => twerk.invoke('agents.archive', { id: agent.id, discardChanges }));
}

function Message({ m }: { m: ChatMessage }) {
  const b = m.body;
  switch (b.type) {
    case 'user':
      return <div className="msg msg-user">{b.text}</div>;
    case 'assistant':
      return <div className="msg msg-assistant">{b.text}</div>;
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
}

export function ChatView({ agent }: { agent: Agent }) {
  const messages = useChat((s) => s.messages[agent.id] ?? NO_MESSAGES);
  const streaming = useChat((s) => s.streaming[agent.id] ?? '');
  const permissions = useChat((s) => s.permissions[agent.id]);
  const room = useRooms((s) => s.rooms.find((r) => r.id === agent.roomId));
  const terminal = useAppState((s) => s.terminals.find((t) => t.agentId === agent.id));
  const [tab, setTab] = useState<'chat' | 'terminal'>(terminal ? 'terminal' : 'chat');
  const [draft, setDraft] = useState('');
  const [escArmed, setEscArmed] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = BUSY_STATUSES.includes(agent.status);

  useEffect(() => {
    void loadTranscript(agent.id);
    input.current?.focus();
  }, [agent.id]);

  // Stick to the bottom as new output arrives.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streaming, permissions?.length]);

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
        void attempt(() => twerk.invoke('agents.interrupt', { id: agent.id }));
      } else {
        setEscArmed(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [agent.id, busy, escArmed]);

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    const ok = await attempt(() => twerk.invoke('agents.send', { id: agent.id, text }));
    if (ok === undefined) setDraft(text);
  };

  return (
    <section className="chat">
      <header className="chat-header">
        <div>
          <h2>{agent.name}</h2>
          <div className="chat-sub">
            {room?.name ?? 'Unknown room'}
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
          <select
            className="mode-select"
            aria-label="Permissions"
            title="How it asks before using tools"
            value={agent.permissionMode}
            onChange={(e) =>
              void attempt(() =>
                twerk.invoke('agents.setPermissionMode', {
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
              onClick={() => void attempt(() => twerk.invoke('agents.interrupt', { id: agent.id }))}
            >
              Interrupt
            </button>
          )}
          <button className="btn" onClick={() => void archiveAgent(agent)} disabled={Boolean(terminal)}>
            Archive
          </button>
        </div>
      </header>

      <nav className="tabs" role="tablist">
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
              void attempt(() => twerk.invoke('terminal.close', { id: terminal.id }));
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

      <div className="transcript" ref={scroller} hidden={tab !== 'chat'}>
        {messages.length === 0 && !streaming && (
          <div className="empty">
            <p>Say hello to {agent.name}.</p>
            <p className="hint">
              It works in {agent.worktreePath ?? room?.path ?? 'its room'} and asks before running tools.
            </p>
          </div>
        )}
        {messages.map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {streaming && <div className="msg msg-assistant msg-streaming">{streaming}</div>}
        {permissions?.map((p) => (
          <PermissionPrompt key={p.requestId} p={p} />
        ))}
      </div>

      <footer className="composer" hidden={tab !== 'chat' || Boolean(terminal)}>
        {escArmed && <div className="esc-hint">Press Esc again to interrupt</div>}
        <textarea
          ref={input}
          value={draft}
          placeholder={
            busy
              ? 'Steer it while it works… (Ctrl+Enter to send)'
              : `Message ${agent.name}… (Ctrl+Enter to send)`
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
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
