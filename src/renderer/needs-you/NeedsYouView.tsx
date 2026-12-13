// The Needs-you panel: everything waiting on the person, oldest first.
// Permission prompts here work the same as in chat.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { agentWorktrees, type Agent, type NeedsYouItem } from '../../shared/models';
import { inDoNotDisturb } from '../../shared/settings';
import { Markdown } from '../chat/Markdown';
import { PermissionPrompt } from '../chat/PermissionPrompt';
import { QuestionForm } from '../chat/QuestionForm';
import { archiveAgent } from '../chat/agent-actions';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt } from '../store/app';
import { awaitsMajordomo, useNeedsYou } from '../store/needs-you';
import { useRooms } from '../store/rooms';
import { decisionDraftKey, useDrafts } from '../store/drafts';
import { summaryLine } from '../chat/report';
import { saveSetting, useSettings } from '../store/settings';
import { useView } from '../store/view';
import { showInChat } from '../rooms/RoomMessage';
import { lab, labAny, labNameClass, r5Danger } from '../lab/flags';
import { LabSidebarToggle } from '../lab/Sidebar';
import { whenShort } from '../lab/transcript';
import { groupByRoom, labGroupRoom, labNeedsYouOrder } from '../lab/needs-you';
import { crewAgents } from './crew';
import { sendKey } from '../chat/composer-keys';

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

/** Do-not-disturb is set in Settings: here it says whether it's on and links there (round four's
    r4-toggle makes it a switch that sets it). */
function DoNotDisturbStatus() {
  const dnd = useSettings((s) => s.settings?.['notify.dnd']);
  const show = useView((s) => s.show);
  // Checked again each minute, so "on now" follows the clock.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!dnd) return null;
  // Round four (r4-toggle): a switch, as every on/off in the app is; the hours stay in Settings.
  if (lab('r4-toggle'))
    return (
      <label
        className="lab-switch-row dnd-status"
        title={`${dnd.start}–${dnd.end}. Change the hours in Settings.`}
      >
        <input
          type="checkbox"
          role="switch"
          checked={dnd.enabled}
          onChange={(e) => void saveSetting('notify.dnd', { ...dnd, enabled: e.target.checked })}
        />
        Do not disturb
        {/* Round six (r6-dnd-short): the switch says it's on; the hours are in its tooltip. */}
        {dnd.enabled && inDoNotDisturb(dnd, now) && !lab('r6-dnd-short') && (
          <span className="muted">on now</span>
        )}
      </label>
    );
  const text = dnd.enabled
    ? `Do not disturb ${dnd.start}–${dnd.end}${inDoNotDisturb(dnd, now) ? ' (on now)' : ''}`
    : 'Do not disturb: off';
  return (
    <button className="link dnd-status" title="Change it in Settings" onClick={() => show('settings')}>
      {text}
    </button>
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

/** How tall the majordomo's message shows on a decision before it folds, in px (as in the CSS). */
const FOLD_PX = 260;

/** Unsent answers (by their note's time) put back in their box already this run, so clearing one keeps it clear. */
const restored = new Set<string>();

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * The majordomo's message asking, folded when long, and a box to answer it
 * here: the answer goes to the majordomo as the person's own message, and the
 * decision stays until the majordomo closes it. Half-typed answers are kept
 * per decision, like the chat's drafts.
 */
function DecisionCard({ item }: { item: Extract<NeedsYouItem, { kind: 'decision' }> }) {
  const key = decisionDraftKey(item.id);
  const draft = useDrafts((s) => s.drafts[key] ?? '');
  const setDraft = useDrafts((s) => s.setDraft);
  const [sending, setSending] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const [long, setLong] = useState(false);
  const message = useRef<HTMLDivElement>(null);
  const text = item.message?.text;
  useLayoutEffect(() => {
    const el = message.current;
    setLong(Boolean(el && el.scrollHeight > FOLD_PX + 1));
  }, [text]);
  // An answer that never went goes back in the box, unless something's typed there.
  const unsent = item.unsent;
  useEffect(() => {
    const mark = unsent && `${item.id}:${unsent.createdAt}`;
    if (!unsent || !mark || restored.has(mark)) return;
    restored.add(mark);
    if (!useDrafts.getState().drafts[key]) setDraft(key, unsent.text);
  }, [unsent, item.id, key, setDraft]);

  const send = async () => {
    const answer = draft.trim();
    if (!answer || sending) return;
    setSending(true);
    setDraft(key, '');
    const sent = await attempt(async () => {
      await estate.invoke('needsYou.reply', { id: item.id, text: answer });
      return true;
    });
    // It didn't go: put the text back, unless something new was typed meanwhile.
    if (!sent) setDraft(key, useDrafts.getState().drafts[key] || answer);
    setSending(false);
  };

  return (
    <div className="ny-body">
      <p className="ny-question">{item.question}</p>
      {text && (
        <>
          <div ref={message} className={`ny-message msg msg-assistant ${long && !unfolded ? 'folded' : ''}`}>
            <Markdown text={text} />
          </div>
          {long && (
            <button className="link" onClick={() => setUnfolded((u) => !u)}>
              {unfolded ? 'Show less' : 'Show full message'}
            </button>
          )}
        </>
      )}
      <div className="ny-reply">
        <textarea
          value={draft}
          aria-label={`Your answer: ${item.question}`}
          placeholder="Your answer to the majordomo… (Enter to send, Shift+Enter for a new line)"
          rows={2}
          onChange={(e) => setDraft(key, e.target.value)}
          onKeyDown={(e) => {
            if (sendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="btn small primary" onClick={() => void send()} disabled={!draft.trim() || sending}>
          Send
        </button>
      </div>
      <p className="muted">
        {unsent
          ? `Your last answer wasn't sent (${unsent.reason}).${draft.includes(unsent.text) ? " It's back in the box to send again." : ` It was: “${summaryLine(unsent.text)}”`}`
          : item.answeredAt
            ? `You answered ${lab('time-b') ? whenShort(item.answeredAt) : `at ${clock(item.answeredAt)}`}. It stays here until the majordomo closes it.`
            : 'Or reply in the majordomo’s chat.'}
      </p>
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
  // Round two greys it too: answered, and waiting on the majordomo to close it.
  const answered = awaitsMajordomo(item) && labAny('grey-m', 'grey-mix', 'r2-grey');
  return (
    <li className={`ny-item ny-${item.kind}${answered ? ' lab-answered' : ''}`}>
      <div className="ny-head">
        <strong className={labNameClass(agent?.role ?? null)}>{name}</strong>
        {room && <span className="ny-room">{room.name}</span>}
        <span className="ny-kind">
          {item.kind === 'permission' && item.questions ? KIND_LABEL.question : KIND_LABEL[item.kind]}
        </span>
        <span
          className="ny-time"
          title={lab('time-b') ? new Date(item.createdAt).toLocaleString() : undefined}
        >
          {lab('time-b') ? whenShort(item.createdAt) : clock(item.createdAt)}
        </span>
      </div>
      {item.kind === 'permission' && <PermissionPrompt p={item} />}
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
        {(item.kind === 'done' || item.kind === 'error' || item.kind === 'decision') && (
          <button
            className="link"
            data-intent={r5Danger()}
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
  const items = labNeedsYouOrder(useNeedsYou((s) => s.items));
  return (
    <section className="needs-you">
      <header className="chat-header">
        <LabSidebarToggle />
        <div>
          <h2>Needs you</h2>
          <div className="chat-sub">
            Prompts, questions, decisions to make, errors, finished work and agents to spare, oldest first
          </div>
        </div>
        <DoNotDisturbStatus />
      </header>
      {items.length === 0 ? (
        <div className="empty">
          <p>Nothing needs you right now.</p>
          <p className="hint">You'll get a notification when something does.</p>
        </div>
      ) : lab('r3-ny-group') ? (
        <LabRoomGroups items={items} />
      ) : (
        <ul className="ny-list">
          {items.map((i) => (
            <NeedsYouCard key={i.id} item={i} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** ME-93 lab, round three: a box per room, its items as rows inside it. */
function LabRoomGroups({ items }: { items: NeedsYouItem[] }) {
  const agents = useAgents((s) => s.agents);
  const rooms = useRooms((s) => s.rooms);
  const groups = groupByRoom(items, (i) =>
    labGroupRoom(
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
    <ul className="ny-list lab-ny-groups">
      {groups.map((g) => (
        <li key={g.roomId ?? ''} className="lab-ny-group">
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
