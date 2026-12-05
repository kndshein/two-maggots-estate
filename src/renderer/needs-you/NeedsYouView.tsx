// The Needs-you panel: everything waiting on the person, oldest first.
// Permission prompts here work the same as in chat.

import { useEffect, useState } from 'react';
import type { DoNotDisturb, NeedsYouItem } from '../../shared/models';
import { Markdown } from '../chat/Markdown';
import { PermissionPrompt } from '../chat/PermissionPrompt';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt } from '../store/app';
import { useNeedsYou } from '../store/needs-you';
import { useRooms } from '../store/rooms';

/** A question from an agent (the majordomo's ask_papa), answered with an option or free text. */
export function QuestionCard({ item }: { item: Extract<NeedsYouItem, { kind: 'question' }> }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const answer = async (value: string) => {
    if (!value.trim()) return;
    setBusy(true);
    await attempt(() => estate.invoke('needsYou.answer', { id: item.id, answer: value.trim() }));
    setBusy(false);
  };
  return (
    <div className="question" role="group" aria-label="Question">
      <div className="question-text">
        <Markdown text={item.question} />
      </div>
      {item.options && (
        <div className="question-options">
          {item.options.map((o) => (
            <button key={o} className="btn small" disabled={busy} onClick={() => void answer(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <form
        className="question-answer"
        onSubmit={(e) => {
          e.preventDefault();
          void answer(text);
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={item.options ? 'Or type an answer…' : 'Type an answer…'}
          maxLength={20_000}
        />
        <button type="submit" className="btn primary small" disabled={busy || !text.trim()}>
          Answer
        </button>
      </form>
    </div>
  );
}

function DoNotDisturbSettings() {
  const [dnd, setDnd] = useState<DoNotDisturb | null>(null);
  useEffect(() => {
    void attempt(() => estate.invoke('notify.getDnd', {})).then((v) => v && setDnd(v));
  }, []);
  if (!dnd) return null;
  const save = (next: DoNotDisturb) => {
    setDnd(next);
    void attempt(() => estate.invoke('notify.setDnd', next));
  };
  return (
    <label className="dnd">
      <input
        type="checkbox"
        checked={dnd.enabled}
        onChange={(e) => save({ ...dnd, enabled: e.target.checked })}
      />
      Do not disturb from
      <input
        type="time"
        value={dnd.start}
        aria-label="Do not disturb from"
        onChange={(e) => e.target.value && save({ ...dnd, start: e.target.value })}
      />
      to
      <input
        type="time"
        value={dnd.end}
        aria-label="Do not disturb until"
        onChange={(e) => e.target.value && save({ ...dnd, end: e.target.value })}
      />
    </label>
  );
}

const KIND_LABEL: Record<NeedsYouItem['kind'], string> = {
  permission: 'Wants permission',
  question: 'Has a question',
  error: 'Hit an error',
  done: 'Finished',
};

function Item({ item }: { item: NeedsYouItem }) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === item.agentId));
  const room = useRooms((s) => s.rooms.find((r) => r.id === agent?.roomId));
  const select = useAgents((s) => s.select);
  const name = agent?.name ?? 'An agent';
  return (
    <li className={`ny-item ny-${item.kind}`}>
      <div className="ny-head">
        <strong>{name}</strong>
        {room && <span className="ny-room">{room.name}</span>}
        <span className="ny-kind">{KIND_LABEL[item.kind]}</span>
        <span className="ny-time">
          {new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </span>
      </div>
      {item.kind === 'permission' && (
        <PermissionPrompt p={{ requestId: item.requestId, tool: item.tool, input: item.input }} />
      )}
      {item.kind === 'question' && <QuestionCard item={item} />}
      {item.kind === 'error' && (
        // Error messages come from the app and engines, not Markdown: shown as written.
        <p className="ny-body ny-error-text msg-error">{item.message}</p>
      )}
      {item.kind === 'done' && (
        <div className="ny-body">
          <Markdown text={item.summary} />
        </div>
      )}
      <div className="ny-actions">
        {agent && (
          <button className="link" onClick={() => select(agent.id)}>
            Open {name}
          </button>
        )}
        {(item.kind === 'done' || item.kind === 'error') && (
          <button
            className="link"
            onClick={() => void attempt(() => estate.invoke('needsYou.dismiss', { id: item.id }))}
          >
            Dismiss
          </button>
        )}
      </div>
    </li>
  );
}

export function NeedsYouView() {
  const items = useNeedsYou((s) => s.items);
  return (
    <section className="needs-you">
      <header className="chat-header">
        <div>
          <h2>Needs you</h2>
          <div className="chat-sub">Prompts, questions, errors and finished work, oldest first</div>
        </div>
        <DoNotDisturbSettings />
      </header>
      {items.length === 0 ? (
        <div className="empty">
          <p>Nothing needs you right now.</p>
          <p className="hint">You'll get a notification when something does.</p>
        </div>
      ) : (
        <ul className="ny-list">
          {items.map((i) => (
            <Item key={i.id} item={i} />
          ))}
        </ul>
      )}
    </section>
  );
}
