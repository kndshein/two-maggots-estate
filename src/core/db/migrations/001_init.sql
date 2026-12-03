-- Phase 1: rooms, agents, chat transcripts, settings.
-- Later phases add events, needs_you and delegations in their own migrations.

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('repo','workspace')),
  path TEXT NOT NULL,
  layout_x INTEGER, layout_y INTEGER, layout_w INTEGER, layout_h INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE room_repos (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  PRIMARY KEY (room_id, repo_path)
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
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
  archived_at INTEGER
);
CREATE INDEX agents_room ON agents(room_id);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  role TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_agent ON messages(agent_id, created_at);

CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
