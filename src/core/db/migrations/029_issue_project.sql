-- Each issue's Linear project, by name (ME-205): its client's code is the part
-- before the first ":" ("MB: 2026-Q4"), shown where the person picks an issue
-- to put time on. project_at is when Linear last told it (the project may be
-- none); null: never yet, so it's asked. Rows from before start that way.
ALTER TABLE issues ADD COLUMN project TEXT;
ALTER TABLE issues ADD COLUMN project_at INTEGER;
