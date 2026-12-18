import { create } from 'zustand';
import type { AgentStatus } from '../../shared/agent-events';
import type { Agent } from '../../shared/models';
import { useView } from './view';

interface AgentsState {
  agents: Agent[];
  /** Whether the list has come from main: till then, an agent missing from it may only not be in yet. */
  loaded: boolean;
  selectedId: string | null;
  setAgents(agents: Agent[]): void;
  setStatus(agentId: string, status: AgentStatus): void;
  select(agentId: string | null): void;
}

export const useAgents = create<AgentsState>((set) => ({
  agents: [],
  loaded: false,
  selectedId: null,
  // With nothing else picked, the majordomo is.
  setAgents: (agents) =>
    set((s) => ({
      agents,
      loaded: true,
      selectedId:
        s.selectedId && agents.some((a) => a.id === s.selectedId)
          ? s.selectedId
          : (agents.find((a) => a.role === 'lead')?.id ?? null),
    })),
  setStatus: (agentId, status) =>
    set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, status } : a)) })),
  // Picking an agent shows its chat, so any panel closes.
  select: (selectedId) => {
    useView.getState().show(null);
    set({ selectedId });
  },
}));

/** Whether the agent shows on the room's card: its workers do. What no card shows, the Running panel does. */
export function onRoomCard(agent: Agent, roomId: string): boolean {
  return agent.roomId === roomId && agent.role !== 'lead';
}
