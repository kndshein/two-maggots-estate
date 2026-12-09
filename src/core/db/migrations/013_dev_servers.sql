-- Dev servers the app runs for agents (ME-105).

-- The person's overrides; null works it out from the worktree's package.json.
-- dev_command may contain {port}. dev_node is a Node version, like "22" or "24.13".
ALTER TABLE rooms ADD COLUMN dev_command TEXT;
ALTER TABLE rooms ADD COLUMN dev_node TEXT;
-- The room's fixed port: stored when first given out (or set by the person), so
-- it stays the same across restarts and no two rooms share one.
ALTER TABLE rooms ADD COLUMN dev_port INTEGER;

-- Servers running now, one per agent. Only for cleanup: rows left by a crash
-- name processes to stop at the next start, then the table is emptied.
CREATE TABLE dev_servers (
  agent_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  port INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  started_at INTEGER NOT NULL
);
