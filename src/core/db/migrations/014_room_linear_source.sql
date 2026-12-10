-- Where a room's Linear issues come from (ME-101): an initiative (all its
-- projects) or one project, by the id Linear's MCP tools take. Only the id:
-- names come from Linear when shown, so nothing here goes stale.
ALTER TABLE rooms ADD COLUMN linear_kind TEXT CHECK (linear_kind IN ('initiative', 'project'));
ALTER TABLE rooms ADD COLUMN linear_id TEXT;
