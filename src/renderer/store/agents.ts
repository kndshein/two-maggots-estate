import { create } from 'zustand';
import type { AgentStatus } from '../../shared/agent-events';
import type { Agent } from '../../shared/models';

interface AgentsState {
  agents: Agent[];
  selectedId: string | null;
  setAgents(agents: Agent[]): void;
  setStatus(agentId: string, status: AgentStatus): void;
  select(agentId: string | null): void;
}

export const useAgents = create<AgentsState>((set) => ({
  agents: [],
  selectedId: null,
  setAgents: (agents) =>
    set((s) => ({
      agents,
      selectedId: s.selectedId && agents.some((a) => a.id === s.selectedId) ? s.selectedId : null,
    })),
  setStatus: (agentId, status) =>
    set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, status } : a)) })),
  select: (selectedId) => set({ selectedId }),
}));
