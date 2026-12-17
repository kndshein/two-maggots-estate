-- ME-224: the last moment the app was known to be running (saved every
-- minute, and as it closes), at most one row. Time from then until it starts
-- again was spent with the app closed, which is never the person's presence
-- (PersonTime.input): only what's left of the gap since they were last seen
-- counts.
CREATE TABLE app_ran (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
);

-- Up to when the time since the person's last input was counted before
-- their next (PersonTime.catchUp, as an issue is closed). Apart from
-- last_seen_at: a time away is judged from their last input, but neither it
-- nor counting after a restart may take in what was counted already.
ALTER TABLE presence ADD COLUMN counted_at INTEGER;
