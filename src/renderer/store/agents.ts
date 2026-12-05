import { create } from 'zustand';
import type { AgentStatus } from '../../shared/agent-events';
import type { Agent } from '../../shared/models';
import { useNeedsYou } from './needs-you';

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
  // With nothing else picked, the majordomo is.
  setAgents: (agents) =>
    set((s) => ({
      agents,
      selectedId:
        s.selectedId && agents.some((a) => a.id === s.selectedId)
          ? s.selectedId
          : (agents.find((a) => a.role === 'lead')?.id ?? null),
    })),
  setStatus: (agentId, status) =>
    set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, status } : a)) })),
  // Picking an agent shows its chat, so the Needs-you panel closes.
  select: (selectedId) => {
    useNeedsYou.getState().setOpen(false);
    set({ selectedId });
  },
}));
