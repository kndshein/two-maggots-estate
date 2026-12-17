-- ME-224: the last moment the app was known to be running (saved every
-- minute, and as it closes), at most one row. Time from then until it starts
-- again was spent with the app closed, which is never the person's presence.
CREATE TABLE app_ran (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
);

-- Each time the app was closed, as it started again (IssueTimeRepo.started):
-- none of it counts for the person, nor in a time away they're asked about.
CREATE TABLE app_closed (
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL
);
CREATE INDEX app_closed_end ON app_closed (end_at);
