-- What each agent's turns used in tokens, as its engine reports them: one row
-- per model a turn used. Rows older than 90 days are deleted (TokenUseRepo).
-- No foreign key: what an agent used still counts after its room is removed.
CREATE TABLE token_use (
  id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  at INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  -- Times the session compacted its conversation in that turn (on one of the turn's rows).
  compactions INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX token_use_at ON token_use(at);
