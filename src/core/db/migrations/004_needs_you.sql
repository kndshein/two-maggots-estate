-- Phase 4: things waiting on the person (permission prompts, questions,
-- errors, finished turns), for the Needs-you list, badge and notifications.

CREATE TABLE needs_you (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- 'permission' | 'question' | 'error' | 'done'
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX needs_you_open ON needs_you(resolved_at, created_at);
