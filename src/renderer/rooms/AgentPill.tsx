// An agent as a pill: its engine's mark (the majordomo's crown) and its name, the
// pill's colour saying whether it's working, waiting on the person or stopped.
// It waits on the person when Needs-you shows an ask of its (ME-224), except the
// majordomo's questions inside a room's thread (majordomoWaitsOn); an outline says
// it waits on the majordomo instead.

import { agentWaitsOn, type AskWaitsOn } from '../../shared/threads';
import type { Agent } from '../../shared/models';
import { ENGINE_ICON } from '../icons';
import { BUSY_STATUSES, ENGINE_LABEL, STATUS_LABEL } from '../status';
import { useAgents } from '../store/agents';
import { majordomoWaitsOn } from '../store/needs-you';
import { useThreads } from '../store/threads';
import { useView } from '../store/view';
import '../styles-needsyou.css';

/** What the majordomo's pill says it waits on (see majordomoWaitsOn). */
export function useMajordomoWaitsOn(lead: Agent | undefined): AskWaitsOn | null {
  return useThreads((s) => (lead ? majordomoWaitsOn(lead.id, s.threads) : null));
}

/** What an agent's pill says it waits on. */
export function useAgentWaitsOn(agentId: string): AskWaitsOn | null {
  return useThreads((s) => agentWaitsOn(agentId, s.threads));
}

type PillState = 'idle' | 'working' | 'waiting' | 'asking' | 'error';

/**
 * `waitsOn`: what its open asks wait on. The person outranks an error, which
 * outranks the majordomo, which outranks working. Never yellow from the
 * agent's status alone: a prompt the majordomo sees to isn't the person's.
 */
export function pillState(agent: Agent, waitsOn: AskWaitsOn | null): PillState {
  if (waitsOn === 'papa') return 'waiting';
  if (agent.status === 'error') return 'error';
  if (waitsOn === 'majordomo') return 'asking';
  return BUSY_STATUSES.includes(agent.status) ? 'working' : 'idle';
}

const STATE_WORD: Record<PillState, string | null> = {
  idle: null,
  working: null,
  waiting: 'Needs you',
  asking: 'Waiting on the majordomo',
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
  return <Pill agent={agent} state={pillState(agent, useAgentWaitsOn(agent.id))} />;
}

/** The majordomo's pill. What waits on the person in a room is the room's, not the majordomo's. */
export function MajordomoPill() {
  const lead = useAgents((s) => s.agents.find((a) => a.role === 'lead'));
  const waitsOn = useMajordomoWaitsOn(lead);
  if (!lead) return null;
  return (
    <div className="lead-pill-row">
      <Pill agent={lead} state={pillState(lead, waitsOn)} />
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
