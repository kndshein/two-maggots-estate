-- What the majordomo still has to be told of the agents' work: kept until the
-- turn in which it read it ends, so a quit, a crash or a failed send loses
-- neither a question for the person nor what they told an agent themselves.
CREATE TABLE lead_news (
  id TEXT PRIMARY KEY,
  body_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- How far into an agent's chat the majordomo has been told (PassedOn).
ALTER TABLE agents ADD COLUMN passed_on_json TEXT;
