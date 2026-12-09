// Which of an archive offer's agents the Needs-you card still offers. The
// offer is pruned in main as agents get new work; this covers the moments
// before that reaches the panel.

import type { Agent, NeedsYouItem } from '../../shared/models';
import { BUSY_STATUSES } from '../status';

/**
 * The offer's agents that are idle, with its issue still their latest task.
 * `issues`: each agent's latest task's issue id (null: none); one not looked
 * up yet isn't offered.
 */
export function tidyAgents(
  item: Extract<NeedsYouItem, { kind: 'tidy' }>,
  agents: Agent[],
  issues: Record<string, string | null>,
): Agent[] {
  return agents.filter(
    (a) =>
      item.agentIds.includes(a.id) && !BUSY_STATUSES.includes(a.status) && issues[a.id] === item.issue.id,
  );
}
