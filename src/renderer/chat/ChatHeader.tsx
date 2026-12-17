// A chat's header, in one row: the agent's name, its room and branch, then the
// Chat | Terminal toggle (not for the lead, nor read-only agents), its
// permission mode and a ⋯ menu for the rest. The issue it's on, with the time
// kept for it, is a row of its own under it.

import { READ_ONLY_ENGINES, type PermissionMode } from '../../shared/agent-events';
import {
  MAX_FAILURES_IN_A_ROW,
  type Agent,
  type IssueRef,
  type IssueTime,
  type Room,
} from '../../shared/models';
import type { OpenTerminal } from '../../shared/ipc';
import { formatMs, issueMs } from '../issue-clock';
import { IssueLink } from '../issue-time';
import { Icon } from '../icons';
import { Menu } from '../Menu';
import { acronyms } from '../rooms/acronyms';
import { switchDevServer } from '../rooms/RunningPanel';
import { BUSY_STATUSES, ENGINE_LABEL, PERMISSION_LABEL, permissionShort, STATUS_LABEL } from '../status';
import { estate } from '../estate';
import { attempt, useAppState } from '../store/app';
import { useRooms } from '../store/rooms';
import { laterClock } from '../usage-format';
import { archiveAgent, freshSession } from './agent-actions';
import { nameClass } from './names';

interface ChatHeaderProps {
  agent: Agent;
  room: Room | undefined;
  issue: IssueRef | null;
  issueTime: IssueTime | undefined;
  now: number;
  tab: 'chat' | 'terminal';
  setTab(tab: 'chat' | 'terminal'): void;
  terminal: OpenTerminal | undefined;
  queued: number;
  devServer: boolean;
}

/** The room in the header: as its acronym, the collapsed sidebar's, with the full name and path on hover. */
function RoomName({ room }: { room: Room | undefined }) {
  const short = useRooms((s) => (room ? acronyms(s.rooms).get(room.id) : undefined));
  if (!room) return <span>Unknown room</span>;
  return (
    <span className="header-acro" title={`${room.name}\n${room.path}`}>
      {short}
    </span>
  );
}

/**
 * The agent's permission mode: the bar shows the chosen mode short and only as wide as
 * that, with the full names in the list. A native select is as wide
 * as its longest option and shows the option's own text, so the short name is drawn
 * over an invisible select that still takes the clicks and keys.
 */
function ModeSelect({ agent }: { agent: Agent }) {
  if (READ_ONLY_ENGINES.has(agent.engine)) {
    return (
      <span
        className="fit-select-face"
        title={`${ENGINE_LABEL[agent.engine]} agents only read: files, git and the web. They can't change anything.`}
      >
        Read-only
      </span>
    );
  }
  const mode = agent.permissionMode;
  const select = (
    <select
      aria-label="Permissions"
      title={`How it asks before using tools: ${PERMISSION_LABEL[mode]}`}
      value={mode}
      onChange={(e) =>
        void attempt(() =>
          estate.invoke('agents.setPermissionMode', { id: agent.id, mode: e.target.value as PermissionMode }),
        )
      }
    >
      {(Object.keys(PERMISSION_LABEL) as PermissionMode[]).map((m) => (
        <option key={m} value={m}>
          {PERMISSION_LABEL[m]}
        </option>
      ))}
    </select>
  );
  return (
    <span className="fit-select">
      <span className="fit-select-face" aria-hidden>
        {permissionShort(mode)}
        <Icon name="down" />
      </span>
      {select}
    </span>
  );
}

export function ChatHeader(p: ChatHeaderProps) {
  const { agent, room, issue, issueTime, now, tab, setTab, terminal } = p;
  const uat = useAppState((s) => s.uat);
  const isLead = agent.role === 'lead';
  const busy = BUSY_STATUSES.includes(agent.status);
  const blocked = useRooms((s) => (agent.roomId ? s.load[agent.roomId]?.blocked.includes(agent.id) : false));
  const resumesAt = useRooms((s) => (agent.roomId ? s.load[agent.roomId]?.paused[agent.id] : undefined));
  const status = terminal ? 'In the terminal' : STATUS_LABEL[agent.status];
  const closeTerminal = () => {
    if (terminal) void attempt(() => estate.invoke('terminal.close', { id: terminal.id }));
    setTab('chat');
  };
  return (
    <>
      <header className="chat-header agent-header">
        <h2 className="header-name">
          {/* The majordomo's status colours its crown, in the dot's place. */}
          <span
            className={`${isLead ? 'crown' : 'dot'} status-${agent.status}`}
            title={status}
            aria-label={status}
            role="img"
          />
          <span className={nameClass(agent.role)}>{agent.name}</span>
        </h2>
        <div className="header-details">
          {isLead ? <span>Hands your goals to the agents</span> : <RoomName room={room} />}
          {agent.engine !== 'claude' && <span className="engine-tag">{ENGINE_LABEL[agent.engine]}</span>}
          {agent.helperFor && (
            <span
              className="engine-tag"
              title="Brought in for urgent work: archived once the issue is done or released"
            >
              Helper for {agent.helperFor}
            </span>
          )}
          {agent.branch && (
            <code className="branch" title={agent.worktreePath ?? undefined}>
              {agent.branch}
            </code>
          )}
        </div>
        <div className="chat-actions">
          {!isLead && !READ_ONLY_ENGINES.has(agent.engine) && (
            <div className="seg" role="tablist">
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
                  className="seg-close"
                  data-intent="danger"
                  title="Close the terminal"
                  aria-label="Close the terminal"
                  onClick={closeTerminal}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          )}
          <ModeSelect agent={agent} />
          <Menu>
            {(close) => (
              <>
                {busy && !terminal && (
                  <button
                    role="menuitem"
                    className="menu-danger"
                    onClick={() => (
                      void attempt(() => estate.invoke('agents.interrupt', { id: agent.id })),
                      close()
                    )}
                  >
                    Interrupt
                  </button>
                )}
                {isLead && (
                  <button
                    role="menuitem"
                    disabled={busy || p.queued > 0}
                    title={
                      busy || p.queued > 0
                        ? 'Wait for it to finish replying (and its queue to empty), or interrupt it'
                        : undefined
                    }
                    onClick={() => (void freshSession(agent), close())}
                  >
                    New session
                  </button>
                )}
                {!isLead && agent.worktreePath && !p.devServer && (
                  <button role="menuitem" onClick={() => (void switchDevServer(agent.id), close())}>
                    Start dev server
                  </button>
                )}
                {blocked && (
                  <>
                    <div className="menu-info">
                      Its last {MAX_FAILURES_IN_A_ROW} tasks failed, so the majordomo can't give it more until
                      a turn of its own succeeds (write to it) or you let them go.
                    </div>
                    <button
                      role="menuitem"
                      onClick={() => (
                        void attempt(() => estate.invoke('agents.releaseTasks', { id: agent.id })),
                        close()
                      )}
                    >
                      Let go of failed tasks
                    </button>
                  </>
                )}
                {resumesAt !== undefined && (
                  <>
                    <div className="menu-info">
                      Its task is paused until the usage limit resets. It carries on by itself at about{' '}
                      {laterClock(resumesAt, now)}.
                    </div>
                    <button
                      role="menuitem"
                      disabled={busy}
                      title={busy ? 'Wait for it to finish replying' : undefined}
                      onClick={() => (
                        void attempt(() => estate.invoke('agents.resumeTask', { id: agent.id })),
                        close()
                      )}
                    >
                      Carry on now
                    </button>
                  </>
                )}
                {agent.repoWorktrees.length > 0 && (
                  <div className="menu-info">
                    Repo worktrees:{' '}
                    {agent.repoWorktrees.map((w, i) => (
                      <span key={w.path}>
                        {i > 0 && ', '}
                        <code title={w.path}>{w.repo.split(/[\\/]/).pop()}</code>
                      </span>
                    ))}
                  </div>
                )}
                {!isLead && (
                  <button
                    role="menuitem"
                    className="menu-danger"
                    disabled={Boolean(terminal) || busy}
                    title={busy ? 'Wait for it to finish, or interrupt it, to archive it' : undefined}
                    onClick={() => (void archiveAgent(agent), close())}
                  >
                    Archive
                  </button>
                )}
              </>
            )}
          </Menu>
        </div>
      </header>
      {issue && (
        <div className="issue-bar">
          <IssueLink issue={issue} />
          {issueTime && (
            <span className="issue-bar-time" title="Time kept for this issue, not yet logged">
              {issueTime.growing ? '● ' : ''}
              {formatMs(issueMs(issueTime, Math.max(now, issueTime.asOf), uat))}
            </span>
          )}
        </div>
      )}
    </>
  );
}
