// Which of a crew offer's agents Needs-you still offers. Main drops agents
// from the offer as they get new work; this covers the moments before that
// reaches the window.

import type { Agent } from '../../shared/models';
import { BUSY_STATUSES } from '../status';

/** The offer's agents that still exist and are idle, in the offer's order. */
export function crewAgents(offer: { agentIds: readonly string[] }, agents: Agent[]): Agent[] {
  return offer.agentIds.flatMap((id) => {
    const a = agents.find((x) => x.id === id);
    return a && !BUSY_STATUSES.includes(a.status) ? [a] : [];
  });
}
