-- ME-224: the last moment the app was known to be running (saved every
-- minute, and as it closes), at most one row. Time from then until it starts
-- again was spent with the app closed, which is never the person's presence
-- (PersonTime.input): only what's left of the gap since they were last seen
-- counts.
CREATE TABLE app_ran (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
);
