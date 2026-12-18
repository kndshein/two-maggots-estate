-- ME-224: what an answer to a time away took off the UAT timer (it wasn't
-- testing), so undoing that answer puts it back: JSON
-- {"issueId", "spans": [[start, end], ...], "timer": {"startedAt", "lastSeenAt"} | null},
-- `timer` being the run it stopped. Null: nothing was cut.
ALTER TABLE time_away ADD COLUMN uat_cut_json TEXT;
