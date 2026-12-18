// Needs-you (ME-224): a view of the threads, never a store of its own. One row
// per thread waiting on the person, listing its asks that wait on them, and the
// majordomo's error. Answering a row's ask closes it everywhere (asks.answer),
// as the same ask in the thread or the chat would.

import { useState } from 'react';
import { agentWorktrees, APP_SENDER } from '../../shared/models';
import {
  askQuestions,
  papaAsks,
  waitingSince,
  type Ask,
  type MajordomoError,
  type NeedsYouRow,
  type ThreadSummary,
} from '../../shared/threads';
import { answersInWords } from '../threads/threading';
import { describePermission } from '../chat/permission-format';
import { PermissionPrompt } from '../chat/PermissionPrompt';
import { QuestionForm } from '../chat/QuestionForm';
import { Foldable } from './Foldable';
import { archiveAgent } from '../chat/agent-actions';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt } from '../store/app';
import { useRooms } from '../store/rooms';
import { saveSetting, useSettings } from '../store/settings';
import { answerAsk as answer, useThreads } from '../store/threads';
import { useView } from '../store/view';
import { showInChat } from '../rooms/RoomMessage';
import { NamePill } from '../rooms/AgentPill';
import { ReplyBox, useUnsentLine } from './ReplyBox';
import { crewAgents } from './crew';
import { useFollowBottom } from '../follow-bottom';
import { whenShort } from '../chat/transcript';
import '../styles-needsyou.css';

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

const LATE_NOTE = 'Its turn has ended since, so your answer goes to it as a message.';

const dismiss = (id: string) => attempt(() => estate.invoke('asks.dismiss', { id }));

/**
 * A question in words: options to pick (or type over), or a box to answer in. `compact`: only its
 * options (the box is the chat's, AskAnswer).
 */
function QuestionAsk({
  ask,
  to,
  compact,
}: {
  ask: Ask & { kind: 'question' };
  to: string;
  compact?: boolean;
}) {
  const unsent = useUnsentLine(ask);
  if (!ask.options?.length)
    return compact ? null : (
      <>
        {/* Folded when tall, so one long question doesn't push the rest of the list away. */}
        <div className="ny-question">
          <Foldable text={ask.question} />
        </div>
        <ReplyBox ask={ask} to={to} label={`Your answer: ${ask.question}`} />
      </>
    );
  return (
    <QuestionForm
      questions={askQuestions(ask)!}
      onAnswer={([a]) => answer(ask.id, a!)}
      note={unsent}
      draftId={ask.id}
      compact={compact}
    />
  );
}

/**
 * An agent's prompt. Its questions are answered through asks.answer (late or
 * not); a tool or plan to allow, while live, through the chat's own prompt
 * (its ask closes as it's answered); once late, in words.
 */
function PermissionAsk({
  ask,
  to,
  compact,
}: {
  ask: Ask & { kind: 'permission' };
  to: string;
  /** Its form's options alone, or the live prompt; once late, nothing (AskAnswer's buttons). */
  compact?: boolean;
}) {
  const unsent = useUnsentLine(ask);
  if (ask.questions)
    return (
      <QuestionForm
        questions={ask.questions}
        onAnswer={(answers) => answer(ask.id, answers)}
        onSkip={async () =>
          void (await attempt(() =>
            ask.late
              ? estate.invoke('asks.dismiss', { id: ask.id })
              : estate.invoke('permissions.respond', {
                  requestId: ask.requestId,
                  decision: { behavior: 'deny', message: 'The person skipped the question.' },
                }),
          ))
        }
        note={unsent ?? (ask.late ? LATE_NOTE : undefined)}
        draftId={ask.id}
        compact={compact}
      />
    );
  if (!ask.late) return <PermissionPrompt p={ask} />;
  if (compact) return null;
  return (
    <>
      <p className="ny-question">
        It asked: <strong>{describePermission(ask.tool, ask.input, null).summary}</strong>{' '}
        <span className="muted">({ask.tool})</span>
      </p>
      <ReplyBox ask={ask} to={to} label={`Your answer to ${to}`} note={LATE_NOTE} />
      <div className="ny-actions">
        <button className="link" data-intent="danger" onClick={() => void dismiss(ask.id)}>
          Dismiss
        </button>
      </div>
    </>
  );
}

/** A room has agents beyond its crew: archive them, or keep them (ME-156: says which room). */
function CrewAsk({ ask, roomName }: { ask: Ask & { kind: 'crew' }; roomName: string | null }) {
  const all = useAgents((s) => s.agents);
  const agents = crewAgents(ask, all);
  const [busy, setBusy] = useState(false);
  const one = agents.length === 1;
  // One by one: an agent with uncommitted changes still asks on its own. Main
  // closes the ask once none of them is left to offer.
  const archiveAll = async () => {
    setBusy(true);
    for (const a of agents) await archiveAgent(a, { confirmed: true });
    setBusy(false);
  };
  if (agents.length === 0) {
    return <p>None of them is free to archive now: they&apos;re archived or working.</p>;
  }
  return (
    <>
      <p>
        {roomName ?? 'This room'} has more agents than its crew needs. Archive{' '}
        {agents.map((a) => a.name).join(', ')}?{' '}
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
        <button className="btn small" disabled={busy} onClick={() => void dismiss(ask.id)}>
          Keep {one ? 'it' : 'them'}
        </button>
      </div>
    </>
  );
}

/** Something the majordomo wants the person to know: closed once they've seen it. `compact`: its box says it. */
function NoticeAsk({ ask, compact }: { ask: Ask & { kind: 'notice' }; compact?: boolean }) {
  return (
    <>
      {!compact && <p>{ask.notice}</p>}
      <div className="ny-actions">
        <button className="btn small" onClick={() => void dismiss(ask.id)}>
          Got it
        </button>
      </div>
    </>
  );
}

/**
 * How to answer an ask waiting on the person, with who asked it when it's an
 * agent's: the same, wherever the ask shows (Needs-you, a thread, the chat).
 * `compact` (at the bottom of the majordomo's chat): only its buttons, the
 * one-click ones that answer it and `answerInChat` for one taken in words; the
 * box that asks it says what it asks.
 */
export function AskAnswer({
  ask,
  roomName,
  compact,
  answerInChat,
}: {
  ask: Ask;
  roomName: string | null;
  compact?: boolean;
  answerInChat?: () => void;
}) {
  const agent = useAgents((s) => s.agents.find((a) => a.id === ask.agentId));
  const loaded = useAgents((s) => s.loaded);
  const unsent = useUnsentLine(ask);
  // The threads can load before the agents do: till then nobody is known archived.
  if (!loaded) return null;
  // Agents lists only those not archived: an ask whose agent is missing has
  // nobody to take an answer, so it can only go (an archived agent's prompt isn't live).
  // The app's asks (plans to choose, queued work) are no agent's: the majordomo hears their answers.
  if (!agent && ask.kind !== 'crew' && ask.agentId !== APP_SENDER)
    return (
      <>
        <p className="muted">The agent that asked this is archived, so there&apos;s nobody to answer.</p>
        <div className="ny-actions">
          <button className="btn small" onClick={() => void dismiss(ask.id)}>
            Dismiss
          </button>
        </div>
      </>
    );
  const fromAgent = agent && agent.role !== 'lead' && ask.kind !== 'crew';
  const to = fromAgent ? agent.name : 'the majordomo';
  const inWords = compact && answerInChat && answersInWords(ask);
  const late = ask.kind === 'permission' && ask.late && !ask.questions;
  return (
    <>
      {fromAgent && (
        <div className="nyt-from">
          <NamePill agent={agent} /> <span className="muted">asks</span>
        </div>
      )}
      {ask.kind === 'question' && <QuestionAsk ask={ask} to={to} compact={compact} />}
      {ask.kind === 'permission' && <PermissionAsk ask={ask} to={to} compact={compact} />}
      {ask.kind === 'crew' && <CrewAsk ask={ask} roomName={roomName} />}
      {ask.kind === 'notice' && <NoticeAsk ask={ask} compact={compact} />}
      {compact && (inWords || late) && (
        <div className="ny-actions">
          {inWords && (
            <button className="btn small" onClick={answerInChat}>
              Answer in chat
            </button>
          )}
          {late && (
            <button className="link" data-intent="danger" onClick={() => void dismiss(ask.id)}>
              Dismiss
            </button>
          )}
        </div>
      )}
      {compact && unsent && <p className="muted">{unsent}</p>}
    </>
  );
}

/** The thread's title: its issue's (linked), or its own (a plan with no issue's short one, ME-201). */
export function ThreadTitle({ summary: { thread } }: { summary: ThreadSummary }) {
  return (
    <span className="nyt-title">
      {thread.issue && (
        <a href={thread.issue.url} target="_blank" rel="noreferrer">
          {thread.issue.id}
        </a>
      )}{' '}
      {thread.title}
    </span>
  );
}

/** Starts the UAT timer on what the ask is about; with no issue to go on, the palette lists them to pick from. */
async function timeUat(askId: string): Promise<void> {
  const started = await attempt(() => estate.invoke('time.uatStart', { askId }));
  if (started === null) useView.getState().setPalette(true, 'Time UAT');
}

/**
 * A thread waiting on the person: its title, its room (`hideRoom` on that
 * room's own page, ME-170), and each ask of its that waits on them.
 */
export function ThreadRow({ summary, hideRoom }: { summary: ThreadSummary; hideRoom?: boolean }) {
  const asks = papaAsks(summary);
  const roomId = summary.thread.roomId;
  const roomName = useRooms((s) => s.rooms.find((r) => r.id === roomId)?.name ?? null);
  const showThread = useView((s) => s.showThread);
  const first = asks[0];
  const since = waitingSince(summary);
  return (
    <li className="ny-item nyt-row">
      <div className="ny-head">
        <ThreadTitle summary={summary} />
        {roomName && !hideRoom && <span className="ny-room">{roomName}</span>}
        {since !== null && <span className="ny-time">{whenShort(since)}</span>}
      </div>
      <ul className="nyt-asks">
        {asks.map((a) => (
          <li key={a.id} className="nyt-ask">
            <AskAnswer ask={a} roomName={hideRoom ? null : roomName} />
          </li>
        ))}
      </ul>
      <div className="ny-actions">
        <button className="link" onClick={() => showThread(summary.thread.id, first?.messageId)}>
          Open thread
        </button>
        {first && (
          <button className="link" onClick={() => void timeUat(first.id)}>
            Time UAT
          </button>
        )}
      </div>
    </li>
  );
}

/** The majordomo's latest turn ended in an error. */
export function ErrorRow({ error }: { error: MajordomoError }) {
  const lead = useAgents((s) => s.agents.find((a) => a.id === error.agentId));
  return (
    <li className="ny-item ny-error nyt-row">
      <div className="ny-head">
        {lead ? <NamePill agent={lead} /> : <strong>The majordomo</strong>}
        <span className="ny-kind">Hit an error</span>
        <span className="ny-time">{whenShort(error.at)}</span>
      </div>
      {/* Error messages come from the app and engines, not Markdown: shown as written. */}
      <p className="ny-error-text msg-error">{error.message}</p>
      <div className="ny-actions">
        <button className="link" onClick={() => showInChat(error.messageId)}>
          Show in the majordomo&apos;s chat
        </button>
        <button
          className="link"
          data-intent="danger"
          onClick={() =>
            void attempt(() => estate.invoke('majordomo.dismissError', { messageId: error.messageId }))
          }
        >
          Dismiss
        </button>
      </div>
    </li>
  );
}

/** Needs-you's rows, in the order main lists them. */
export function NeedsYouRows({ rows, hideRoom }: { rows: NeedsYouRow[]; hideRoom?: boolean }) {
  return (
    <>
      {rows.map((r) =>
        r.kind === 'error' ? (
          <ErrorRow key={`error:${r.error.messageId}`} error={r.error} />
        ) : (
          <ThreadRow key={r.summary.thread.id} summary={r.summary} hideRoom={hideRoom} />
        ),
      )}
    </>
  );
}

export function NeedsYouView() {
  const rows = useThreads((s) => s.waiting);
  const { ref, onScroll } = useFollowBottom<HTMLUListElement>(null, rows);
  return (
    <section className="needs-you">
      <header className="chat-header">
        <div>
          <h2>Needs you</h2>
          <div className="chat-sub">Each thread waiting on your answer, and the majordomo&apos;s errors</div>
        </div>
        <DoNotDisturbSwitch />
      </header>
      {rows.length === 0 ? (
        <div className="empty">
          <p>Nothing needs you right now.</p>
          <p className="hint">You&apos;ll get a notification when something does.</p>
        </div>
      ) : (
        <ul className="ny-list nyt-list" ref={ref} onScroll={onScroll}>
          <NeedsYouRows rows={rows} />
        </ul>
      )}
    </section>
  );
}
