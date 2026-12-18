-- ME-224: a thread merged into its issue's (ThreadRepo.setIssue) is deleted,
-- but its id lives on in what named it: queued work, desk time's views, an open
-- window. Each such id maps to the thread it went into, so a lookup by it
-- (ThreadRepo.get) finds that one, across restarts.
CREATE TABLE thread_merges (
  from_id TEXT PRIMARY KEY,
  into_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE
);
CREATE INDEX thread_merges_into ON thread_merges(into_id);
