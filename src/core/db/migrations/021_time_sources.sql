-- Where each bit of activity came from (ME-153): an agent working, the person
-- in the app, the person's UAT timer, or (ME-152) time away the person chose
-- to count. The Time page shows the UAT part, and a fix to one kind of time
-- can find its rows. Rows from before this, and manual adjustments (kind
-- 'manual'), have none.
ALTER TABLE issue_time ADD COLUMN source TEXT CHECK (source IS NULL OR source IN ('agent', 'person', 'uat', 'away'));

-- The one UAT timer running, if any (at most one row). last_seen_at is the
-- last moment the app knew it was running, so a crash or sleep counts only
-- up to there.
CREATE TABLE uat_timer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  issue_id TEXT NOT NULL REFERENCES issues(id),
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
