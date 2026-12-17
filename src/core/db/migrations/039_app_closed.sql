-- ME-224: each time the app was closed, as it started again
-- (IssueTimeRepo.started): none of it counts for the person, nor in a time away
-- they're asked about. Its own migration, and IF NOT EXISTS, because a
-- database may have applied an earlier form of 038 that already made it, and
-- migrations are tracked by file name only.
CREATE TABLE IF NOT EXISTS app_closed (
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS app_closed_end ON app_closed (end_at);
