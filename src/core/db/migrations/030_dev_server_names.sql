-- Agents' processes by name (ME-159): an agent may run several (a dev server,
-- a watcher, a webhook listener), so a row is keyed by agent and name. The
-- room's dev script is "dev". A process that needs no port has none. Rows
-- left by a crash keep their meaning: each was an agent's dev server.
CREATE TABLE dev_servers_new (
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  room_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  port INTEGER,
  cwd TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  executable TEXT,
  command_line TEXT,
  PRIMARY KEY (agent_id, name)
);
INSERT INTO dev_servers_new (agent_id, name, room_id, pid, port, cwd, started_at, executable, command_line)
  SELECT agent_id, 'dev', room_id, pid, port, cwd, started_at, executable, command_line FROM dev_servers;
DROP TABLE dev_servers;
ALTER TABLE dev_servers_new RENAME TO dev_servers;
