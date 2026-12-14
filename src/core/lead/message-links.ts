// Tells the window what a message in the majordomo's chat is about, once its
// links (MessageLinkRepo) changed.

import type { Repos } from '../db';
import type { EventHub } from '../events/event-hub';

export function publishLinks(
  { repos, hub }: { repos: Repos; hub: EventHub },
  agentId: string,
  messageId: string,
): void {
  hub.publish({ type: 'links-changed', agentId, messageId, links: repos.links.of(messageId) });
}
