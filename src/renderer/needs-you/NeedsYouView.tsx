// The Needs-you panel: everything waiting on the person, oldest first.
// Permission prompts here work the same as in chat.

import { useEffect, useState } from 'react';
import type { DoNotDisturb, NeedsYouItem } from '../../shared/models';
import { Markdown } from '../chat/Markdown';
import { PermissionPrompt } from '../chat/PermissionPrompt';
import { archiveAgent } from '../chat/agent-actions';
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
  plans: 'Plans ready',
  tidy: 'Issue done',
};

/** An issue is done: archive the agents that worked on it, or keep them. */
function TidyCard({ item }: { item: Extract<NeedsYouItem, { kind: 'tidy' }> }) {
  const all = useAgents((s) => s.agents);
  const agents = all.filter((a) => item.agentIds.includes(a.id));
  const [busy, setBusy] = useState(false);
  const dismiss = () => attempt(() => estate.invoke('needsYou.dismiss', { id: item.id }));
  const archiveAll = async () => {
    setBusy(true);
    // One by one: an agent with uncommitted changes still asks on its own. Any not
    // archived (declined, or working again) keep the offer open.
    let all = true;
    for (const a of agents) all = (await archiveAgent(a, { confirmed: true })) && all;
    setBusy(false);
    if (all) await dismiss();
  };
  if (agents.length === 0) {
    return <p className="ny-body">Its agents are already archived.</p>;
  }
  return (
    <div className="ny-body">
      <p>
        <a href={item.issue.url} target="_blank" rel="noreferrer">
          {item.issue.id}
        </a>{' '}
        {item.issue.title} is done. Archive the {agents.length === 1 ? 'agent' : 'agents'} that worked on it (
        {agents.map((a) => a.name).join(', ')})?{' '}
        {agents.length === 1
          ? 'Its worktree is removed; its branch, commits and chat are kept.'
          : 'Their worktrees are removed; their branches, commits and chats are kept.'}
      </p>
      <div className="ny-actions">
        <button className="btn small" disabled={busy} onClick={() => void archiveAll()}>
          Archive {agents.length === 1 ? 'it' : 'them'}
        </button>
        <button className="btn small" disabled={busy} onClick={() => void dismiss()}>
          Keep {agents.length === 1 ? 'it' : 'them'}
        </button>
      </div>
    </div>
  );
}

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
      {item.kind === 'tidy' && <TidyCard item={item} />}
      {item.kind === 'plans' && (
        <p className="ny-body">
          The plans for <em>{item.task}</em> are compared in the majordomo&apos;s chat. Reply there to choose
          one, or to ask about them.
        </p>
      )}
      <div className="ny-actions">
        {agent && (
          <button className="link" onClick={() => select(agent.id)}>
            Open {name}
          </button>
        )}
        {(item.kind === 'done' || item.kind === 'error' || item.kind === 'plans' || item.kind === 'tidy') && (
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
          <div className="chat-sub">
            Prompts, questions, plans to choose from, errors, finished work and done issues, oldest first
          </div>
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
