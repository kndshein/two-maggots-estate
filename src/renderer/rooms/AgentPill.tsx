// An agent as a pill: its engine's mark (the majordomo's crown) and its name, the
// pill's colour saying whether it's working, waiting on the person or stopped.

import { waitsOnMajordomo, type Agent } from '../../shared/models';
import { ENGINE_ICON } from '../icons';
import { BUSY_STATUSES, ENGINE_LABEL, STATUS_LABEL } from '../status';
import { useAgents } from '../store/agents';
import { useChat } from '../store/chat';
import { agentNeedsYou, useNeedsYou } from '../store/needs-you';
import { useView } from '../store/view';

/** Whether the majordomo waits on the person: a prompt, a blocking question, or a decision not about a room. */
export function useMajordomoNeedsYou(lead: Agent | undefined): boolean {
  const waiting = useNeedsYou((s) =>
    Boolean(lead && s.items.some((i) => i.agentId === lead.id && waitsOnMajordomo(i))),
  );
  return useChat((s) => Boolean(lead && (s.permissions[lead.id]?.length ?? 0) > 0)) || waiting;
}

type PillState = 'idle' | 'working' | 'waiting' | 'error';

/** `needsYou`: a prompt or a blocking question of theirs is open. Waiting outranks working. */
export function pillState(agent: Agent, needsYou: boolean): PillState {
  if (needsYou || agent.status === 'waiting_permission') return 'waiting';
  if (agent.status === 'error') return 'error';
  return BUSY_STATUSES.includes(agent.status) ? 'working' : 'idle';
}

const STATE_WORD: Record<PillState, string | null> = {
  idle: null,
  working: null,
  waiting: 'Needs you',
  error: 'Stopped with an error',
};

/** The mark and name, for a pill that's a button or one that only names the agent. */
function PillFace({ agent }: { agent: Pick<Agent, 'name' | 'role' | 'engine'> }) {
  return (
    <>
      {agent.role === 'lead' ? (
        <span className="crown" aria-hidden />
      ) : (
        <img src={ENGINE_ICON[agent.engine]} alt="" width={14} height={14} />
      )}
      <span className="pill-name">{agent.name}</span>
    </>
  );
}

/** The pill that opens the agent's chat. */
function Pill({ agent, state }: { agent: Agent; state: PillState }) {
  const panelOpen = useView((s) => s.panel !== null);
  const selected = useAgents((s) => s.selectedId === agent.id) && !panelOpen;
  const select = useAgents((s) => s.select);
  const what = agent.role === 'lead' ? agent.name : `${agent.name} · ${ENGINE_LABEL[agent.engine]}`;
  const title = `${what} · ${STATE_WORD[state] ?? STATUS_LABEL[agent.status]}`;
  return (
    <button
      className={`pill pill-${state}${selected ? ' selected' : ''}`}
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        select(agent.id);
      }}
    >
      <PillFace agent={agent} />
    </button>
  );
}

export function AgentPill({ agent }: { agent: Agent }) {
  const permissions = useChat((s) => s.permissions);
  const items = useNeedsYou((s) => s.items);
  return <Pill agent={agent} state={pillState(agent, agentNeedsYou(agent.id, permissions, items))} />;
}

/** The majordomo's pill. What waits on the person in a room is the room's, not the majordomo's. */
export function MajordomoPill() {
  const lead = useAgents((s) => s.agents.find((a) => a.role === 'lead'));
  const needsYou = useMajordomoNeedsYou(lead);
  if (!lead) return null;
  return (
    <div className="lead-pill-row">
      <Pill agent={lead} state={pillState(lead, needsYou)} />
    </div>
  );
}

/** A pill in the idle colours that only names the agent, where its state is said beside it. */
export function NamePill({ agent }: { agent: Pick<Agent, 'name' | 'role' | 'engine'> }) {
  return (
    <span className="pill pill-idle pill-plain">
      <PillFace agent={agent} />
    </span>
  );
}
