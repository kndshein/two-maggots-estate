-- Standby names (ME-135): made up by a small model ahead of time, for new agents
-- once the app's own list of names runs out, so making one doesn't wait on a model.
-- They aren't agents' names: one is checked again (AgentManager.nameTaken) as
-- it's taken, and removed then. `style`: the kind of name (NameStyle.key).
CREATE TABLE name_pool (
  style TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (style, name)
);
