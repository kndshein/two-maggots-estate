-- Majordomo: the lead agent isn't in a room, and workers can move between
-- rooms, so agents.room_id becomes nullable. SQLite can't drop NOT NULL, so
-- the table is rebuilt, with foreign keys checked once it's done.
-- Also adds the delegations log.

-- migrate: foreign keys off

CREATE TABLE agents_new (
  id TEXT PRIMARY KEY,
  room_id TEXT REFERENCES rooms(id),
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT,
  role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('worker','lead')),
  session_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  sprite TEXT,
  desk_x INTEGER, desk_y INTEGER,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  permission_mode TEXT NOT NULL DEFAULT 'default'
);
INSERT INTO agents_new
  (id, room_id, name, engine, model, role, session_id, worktree_path, branch, status, sprite,
   desk_x, desk_y, created_at, archived_at, permission_mode)
SELECT id, room_id, name, engine, model, role, session_id, worktree_path, branch, status, sprite,
   desk_x, desk_y, created_at, archived_at, permission_mode
FROM agents;
DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;
CREATE INDEX agents_room ON agents(room_id);

CREATE TABLE delegations (
  id TEXT PRIMARY KEY,
  lead_agent_id TEXT NOT NULL,
  worker_agent_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,           -- 'running' | 'done' | 'failed' | 'cancelled'
  result_text TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX delegations_worker ON delegations(worker_agent_id, created_at);
