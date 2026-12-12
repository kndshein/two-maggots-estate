-- Workspace agents' worktrees of the room's attached repos (ME-90): one per
-- agent per repo, made before its session starts. `repo_path` is the repo as
-- room_repos names it, with no foreign key: a worktree with uncommitted changes
-- stays after its repo is detached. Its branch isn't kept here: the agent may
-- switch it itself, so git says what it is.
CREATE TABLE agent_repo_worktrees (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (agent_id, repo_path)
);
