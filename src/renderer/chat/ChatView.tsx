import { useEffect, useRef, useState } from 'react';
import type { Agent, ChatMessage } from '../../shared/models';
import { attempt } from '../store/app';
import { loadTranscript } from '../store/bridge';
import { useChat } from '../store/chat';
import { useRooms } from '../store/rooms';
import { twerk } from '../twerk';
import { PermissionPrompt } from './PermissionPrompt';
import { ToolCard } from './ToolCard';
import { BUSY_STATUSES, STATUS_LABEL } from '../status';

const NO_MESSAGES: ChatMessage[] = [];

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
            {room?.name ?? 'Unknown room'} ·{' '}
            <span className={`status status-${agent.status}`}>{STATUS_LABEL[agent.status]}</span>
          </div>
        </div>
        <div className="chat-actions">
          {busy && (
            <button
              className="btn"
              onClick={() => void attempt(() => twerk.invoke('agents.interrupt', { id: agent.id }))}
            >
              Interrupt
            </button>
          )}
        </div>
      </header>

      <div className="transcript" ref={scroller}>
        {messages.length === 0 && !streaming && (
          <div className="empty">
            <p>Say hello to {agent.name}.</p>
            <p className="hint">It works in {room?.path ?? 'its room'} and asks before running tools.</p>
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

      <footer className="composer">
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
