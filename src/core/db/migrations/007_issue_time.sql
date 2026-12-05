-- The app keeps the time per Linear issue (agents no longer do): spans of
-- activity on it, manual adjustments, and an entry per time it was done. Work
-- after an issue is done (rework) starts a new entry, logged on its own.

CREATE TABLE issues (
  id TEXT PRIMARY KEY, -- Linear identifier, like GRN-42
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  -- The majordomo was told about it (plans in, task done) and the person
  -- hasn't written about it since: reading in its chat counts for the issue.
  waiting_since INTEGER
);

CREATE TABLE issue_entries (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issues(id),
  completed_at INTEGER NOT NULL,
  days_json TEXT NOT NULL, -- [{date, hours}], one Harvest entry each
  -- When the majordomo was handed it to log; null: hand it over on the next start.
  sent_at INTEGER
);

CREATE TABLE issue_time (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id TEXT NOT NULL REFERENCES issues(id),
  kind TEXT NOT NULL CHECK (kind IN ('activity', 'manual')),
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  adjust_ms INTEGER NOT NULL DEFAULT 0, -- manual only: minutes added (or taken off)
  entry_id TEXT REFERENCES issue_entries(id) -- null until the issue is done
);
CREATE INDEX issue_time_open ON issue_time(issue_id, entry_id);

-- Delegations no longer carry time (its start, and whether it was logged).
ALTER TABLE delegations DROP COLUMN started_at;
ALTER TABLE delegations DROP COLUMN time_reported;
