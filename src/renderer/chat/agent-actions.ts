// Agent actions used from more than one place: the chat header, the command
// palette and the Needs-you offer to archive a room's agents beyond its crew.

import { agentWorktrees, type Agent } from '../../shared/models';
import { estate } from '../estate';
import { attempt } from '../store/app';

/** Starts the majordomo on a fresh session, asking first. */
export async function freshSession(agent: Agent): Promise<void> {
  const ok = window.confirm(
    `Start ${agent.name} on a fresh session? Its chat stays here, but it forgets the conversation: it starts with a short summary of the work under way (open issues, tasks, queues and rooms). Its next message starts the new session.`,
  );
  if (ok) await attempt(() => estate.invoke('agents.freshSession', { id: agent.id }));
}

/** Git doesn't list ignored files as changes, but removing a worktree deletes them too. */
function ignoredNote(agent: Agent): string {
  const n = agentWorktrees(agent).length;
  if (n === 0) return '';
  return `\n\nFiles git ignores in its ${n === 1 ? 'worktree' : 'worktrees'} (like .env or node_modules) are deleted too.`;
}

/** What archiving keeps: its branch, or those in its worktrees of attached repos. */
function keptNote(agent: Agent): string {
  if (agent.repoWorktrees.length === 1) return 'the branch in its worktree and any commits on it are kept';
  if (agent.repoWorktrees.length) return 'the branches in its worktrees and any commits on them are kept';
  return `its branch ${agent.branch ?? ''} and any commits on it are kept`;
}

/**
 * Archives the agent, asking first; and again, listing them, if its worktree
 * has uncommitted changes. `confirmed`: the person already said yes to
 * archiving it (only uncommitted changes still ask).
 */
export async function archiveAgent(agent: Agent, opts: { confirmed?: boolean } = {}): Promise<boolean> {
  const files = await attempt(() => estate.invoke('agents.uncommitted', { id: agent.id }));
  if (files === undefined) return false;
  let discardChanges = false;
  if (files.length > 0) {
    const list = files.slice(0, 8).join('\n') + (files.length > 8 ? `\n…and ${files.length - 8} more` : '');
    const one = agentWorktrees(agent).length === 1;
    const ok = window.confirm(
      `${agent.name}'s ${one ? 'worktree has' : 'worktrees have'} uncommitted changes:\n\n${list}\n\nArchive anyway? ${one ? 'The worktree' : 'Its worktrees'} and these changes are deleted; ${keptNote(agent)}.${ignoredNote(agent)}`,
    );
    if (!ok) return false;
    discardChanges = true;
  } else if (
    !opts.confirmed &&
    !window.confirm(
      `Archive ${agent.name}? Its chat is kept${agent.branch ? ` and its branch ${agent.branch} stays` : ''}.${agent.repoWorktrees.length ? ` ${agent.repoWorktrees.length === 1 ? 'Its repo worktree is' : `Its ${agent.repoWorktrees.length} repo worktrees are`} removed; ${keptNote(agent)}.` : ''}${ignoredNote(agent)}`,
    )
  ) {
    return false;
  }
  const done = await attempt(async () => {
    await estate.invoke('agents.archive', { id: agent.id, discardChanges });
    return true;
  });
  return done ?? false;
}
