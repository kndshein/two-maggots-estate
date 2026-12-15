// The Needs-you panel: everything waiting on the person, in a box per room, oldest first.
// Permission prompts here work the same as in chat.

import { useState } from 'react';
import { agentWorktrees, type Agent, type NeedsYouItem } from '../../shared/models';
import { PermissionPrompt } from '../chat/PermissionPrompt';
import { QuestionForm } from '../chat/QuestionForm';
import { archiveAgent } from '../chat/agent-actions';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt } from '../store/app';
import { useNeedsYou } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { useView } from '../store/view';
import { saveSetting, useSettings } from '../store/settings';
import { showInChat } from '../rooms/RoomMessage';
import { NamePill } from '../rooms/AgentPill';
import { DecisionThread } from './DecisionThread';
import { Foldable } from './Foldable';
import { ReplyBox } from './ReplyBox';
import { groupByRoom, groupRoom } from './grouping';
import { crewAgents } from './crew';

/** The majordomo's question (ask_papa): its options are plain labels. */
export function QuestionCard({ item }: { item: Extract<NeedsYouItem, { kind: 'question' }> }) {
  return (
    <QuestionForm
      questions={[{ question: item.question, options: (item.options ?? []).map((label) => ({ label })) }]}
      onAnswer={([answer]) =>
        attempt(() => estate.invoke('needsYou.answer', { id: item.id, answer: answer! }))
      }
    />
  );
}

/** Do-not-disturb as a switch, as every on/off in the app is; its hours are set in Settings. */
function DoNotDisturbSwitch() {
  const dnd = useSettings((s) => s.settings?.['notify.dnd']);
  if (!dnd) return null;
  return (
    <label className="switch-row dnd-status" title={`${dnd.start}–${dnd.end}. Change the hours in Settings.`}>
      <input
        type="checkbox"
        role="switch"
        checked={dnd.enabled}
        onChange={(e) => void saveSetting('notify.dnd', { ...dnd, enabled: e.target.checked })}
      />
      Do not disturb
    </label>
  );
}

const KIND_LABEL: Record<NeedsYouItem['kind'], string> = {
  permission: 'Wants permission',
  question: 'Has a question',
  error: 'Hit an error',
  done: 'Finished',
  decision: 'Waits on your decision',
  crew: 'Agents to spare',
};

/** A room has agents beyond its crew: archive them, or keep them. */
function CrewCard({ item }: { item: Extract<NeedsYouItem, { kind: 'crew' }> }) {
  const all = useAgents((s) => s.agents);
  const agents = crewAgents(item, all);
  const [busy, setBusy] = useState(false);
  const one = agents.length === 1;
  // One by one: an agent with uncommitted changes still asks on its own. Main
  // closes the card once none of them is left to offer.
  const archiveAll = async () => {
    setBusy(true);
    for (const a of agents) await archiveAgent(a, { confirmed: true });
    setBusy(false);
  };
  if (agents.length === 0) {
    return <p className="ny-body">None of them is free to archive now: they're archived or working.</p>;
  }
  return (
    <div className="ny-body">
      <p>
        {item.room.name} has more agents than its crew needs. Archive {agents.map((a) => a.name).join(', ')}?{' '}
        {/* No worktree, nothing to say goes: a workspace agent before any repo was attached, say. */}
        {!agents.some((a) => agentWorktrees(a).length)
          ? one
            ? 'Its chat is kept.'
            : 'Their chats are kept.'
          : one
            ? agentWorktrees(agents[0]!).length > 1
              ? 'Its worktrees are removed; their branches and commits, and its chat, are kept.'
              : 'Its worktree is removed; its branch, commits and chat are kept.'
            : 'Their worktrees are removed; their branches, commits and chats are kept.'}
      </p>
      <div className="ny-actions">
        <button className="btn small" data-intent="danger" disabled={busy} onClick={() => void archiveAll()}>
          Archive {one ? 'it' : 'them'}
        </button>
        <button
          className="btn small"
          disabled={busy}
          onClick={() => void attempt(() => estate.invoke('needsYou.dismiss', { id: item.id }))}
        >
          Keep {one ? 'it' : 'them'}
        </button>
      </div>
    </div>
  );
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** What was said about the decision, and a box to answer the majordomo. */
function DecisionCard({ item }: { item: Extract<NeedsYouItem, { kind: 'decision' }> }) {
  return (
    <div className="ny-body">
      <p className="ny-question">{item.question}</p>
      {item.thread?.length ? <DecisionThread messages={item.thread} /> : null}
      <ReplyBox
        item={item}
        to="the majordomo"
        label={`Your answer: ${item.question}`}
        note={
          item.answeredAt
            ? 'You answered this, but it’s still open and nobody is working on it.'
            : 'Or reply in the majordomo’s chat.'
        }
      />
    </div>
  );
}

/** What an agent said as it finished (with what that asks first), or its error, and a box to reply to it. */
function ReportCard({
  item,
  agent,
}: {
  item: Extract<NeedsYouItem, { kind: 'done' | 'error' }>;
  /** None once it's archived: then there's nobody to reply to. */
  agent: Agent | undefined;
}) {
  const to = agent?.role === 'lead' ? 'the majordomo' : agent?.name;
  return (
    <div className="ny-body">
      {item.kind === 'error' ? (
        // Error messages come from the app and engines, not Markdown: shown as written.
        <p className="ny-error-text msg-error">{item.message}</p>
      ) : (
        <>
          {item.asks && <p className="ny-question">{item.asks}</p>}
          <Foldable text={item.summary ?? 'Finished.'} />
        </>
      )}
      {to && (
        <ReplyBox item={item} to={to} label={`Your reply to ${to}`} note={`Or reply in ${to}’s chat.`} />
      )}
    </div>
  );
}

/** The room an item is about: a decision names its own (the majordomo has none); else its agent's. */
const itemRoomId = (item: NeedsYouItem, agent: Agent | undefined): string | null | undefined =>
  item.kind === 'decision' ? item.room?.id : agent?.roomId;

/** One item, as the Needs-you panel and a room's page show it. */
export function NeedsYouCard({ item }: { item: NeedsYouItem }) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === item.agentId));
  // As the room is now, if it's still there.
  const roomId = itemRoomId(item, agent);
  const room = useRooms((s) => s.rooms.find((r) => r.id === roomId));
  const select = useAgents((s) => s.select);
  const name = agent?.name ?? 'An agent';
  return (
    <li className={`ny-item ny-${item.kind}`}>
      <div className="ny-head">
        {agent ? <NamePill agent={agent} /> : <strong>{name}</strong>}
        {room && <span className="ny-room">{room.name}</span>}
        <span className="ny-kind">
          {item.kind === 'permission' && item.questions
            ? KIND_LABEL.question
            : item.kind === 'done' && item.asks
              ? 'Needs an answer'
              : KIND_LABEL[item.kind]}
        </span>
        <span className="ny-time">{clock(item.createdAt)}</span>
      </div>
      {item.kind === 'permission' && <PermissionPrompt p={item} lateId={item.late && item.id} />}
      {item.kind === 'question' && <QuestionCard item={item} />}
      {(item.kind === 'error' || item.kind === 'done') && <ReportCard item={item} agent={agent} />}
      {item.kind === 'crew' && <CrewCard item={item} />}
      {item.kind === 'decision' && <DecisionCard item={item} />}
      <div className="ny-actions">
        {(item.kind === 'decision' || item.kind === 'question') && item.messageId ? (
          <button className="link" onClick={() => showInChat(item.messageId as string)}>
            Show in the majordomo&apos;s chat
          </button>
        ) : (
          agent && (
            <button className="link" onClick={() => select(agent.id)}>
              Open {name}
            </button>
          )
        )}
        <button className="link" onClick={() => void timeUat(item.id)}>
          Time UAT
        </button>
        {(item.kind === 'done' || item.kind === 'error' || item.kind === 'decision') && (
          <button
            className="link"
            data-intent="danger"
            title={item.kind === 'decision' ? 'Closes this card without sending an answer' : undefined}
            onClick={() => void attempt(() => estate.invoke('needsYou.dismiss', { id: item.id }))}
          >
            Dismiss
          </button>
        )}
      </div>
    </li>
  );
}

/** Starts the UAT timer on what the card is about; with no issue to go on, the palette lists them to pick from. */
async function timeUat(needsYouId: string): Promise<void> {
  const started = await attempt(() => estate.invoke('time.uatStart', { needsYouId }));
  if (started === null) useView.getState().setPalette(true, 'Time UAT');
}

export function NeedsYouView() {
  const items = useNeedsYou((s) => s.items);
  return (
    <section className="needs-you">
      <header className="chat-header">
        <div>
          <h2>Needs you</h2>
          <div className="chat-sub">
            Prompts, questions, decisions to make, errors, finished work and agents to spare, oldest first
          </div>
        </div>
        <DoNotDisturbSwitch />
      </header>
      {items.length === 0 ? (
        <div className="empty">
          <p>Nothing needs you right now.</p>
          <p className="hint">You'll get a notification when something does.</p>
        </div>
      ) : (
        <RoomGroups items={items} />
      )}
    </section>
  );
}

/** A box per room, its items as rows inside it. */
function RoomGroups({ items }: { items: NeedsYouItem[] }) {
  const agents = useAgents((s) => s.agents);
  const rooms = useRooms((s) => s.rooms);
  const groups = groupByRoom(items, (i) =>
    groupRoom(
      i,
      agents.find((a) => a.id === i.agentId),
    ),
  );
  // A removed room goes by the name its item kept.
  const groupName = (roomId: string | null, first: NeedsYouItem | undefined) =>
    rooms.find((r) => r.id === roomId)?.name ??
    (first?.kind === 'decision' || first?.kind === 'crew'
      ? first.room?.name
      : first?.kind === 'question'
        ? first.rooms?.[0]?.name
        : undefined) ??
    'Not about a room';
  return (
    <ul className="ny-list ny-groups">
      {groups.map((g) => (
        <li key={g.roomId ?? ''} className="ny-group">
          <h3>{groupName(g.roomId, g.items[0])}</h3>
          <ul>
            {g.items.map((i) => (
              <NeedsYouCard key={i.id} item={i} />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
