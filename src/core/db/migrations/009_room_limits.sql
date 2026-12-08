-- A limit on issues in flight per room. What's in flight is worked out from the
-- delegations and issue entries (DelegationRepo.issuesInFlight); only the
-- person's overrides and the work waiting for space are stored.

-- The room's own limit: null uses the default setting, 0 is unlimited.
ALTER TABLE rooms ADD COLUMN issue_limit INTEGER;

-- "Stop counting": an abandoned issue stops being in flight until it's handed out again.
ALTER TABLE issues ADD COLUMN released_at INTEGER;

-- Work the majordomo handed out while its room was full, oldest first. A row
-- becomes a delegation (and is deleted) when it starts.
CREATE TABLE work_queue (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  position INTEGER NOT NULL,
  args_json TEXT NOT NULL, -- QueuedArgs: what delegate was asked
  queued_at INTEGER NOT NULL
);
CREATE INDEX work_queue_room ON work_queue(room_id, position);

-- Start from a clean slate: issues handed out before limits existed don't
-- count (some never got an entry when done with no time), only work handed out
-- from here on. Issues the majordomo only knew from delegations get a row first.
INSERT OR IGNORE INTO issues (id, title, url)
  SELECT json_extract(issue_json, '$.id'), json_extract(issue_json, '$.title'), json_extract(issue_json, '$.url')
  FROM delegations
  WHERE issue_json IS NOT NULL AND json_extract(issue_json, '$.id') IS NOT NULL
    AND json_extract(issue_json, '$.title') IS NOT NULL AND json_extract(issue_json, '$.url') IS NOT NULL;
UPDATE issues SET released_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER);
