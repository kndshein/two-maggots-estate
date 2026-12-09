// Which of a crew offer's agents the Needs-you card still offers. Main drops
// agents from the offer as they get new work; this covers the moments before
// that reaches the panel.

import type { Agent, NeedsYouItem } from '../../shared/models';
import { BUSY_STATUSES } from '../status';

/** The offer's agents that still exist and are idle, in the offer's order. */
export function crewAgents(item: Extract<NeedsYouItem, { kind: 'crew' }>, agents: Agent[]): Agent[] {
  return item.agentIds.flatMap((id) => {
    const a = agents.find((x) => x.id === id);
    return a && !BUSY_STATUSES.includes(a.status) ? [a] : [];
  });
}
