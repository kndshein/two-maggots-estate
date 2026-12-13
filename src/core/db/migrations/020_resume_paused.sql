-- When a paused task carries on by itself (ME-125): the time its engine's
-- usage limit resets. Set only while the task is paused; null for the rest.
ALTER TABLE delegations ADD COLUMN resume_at INTEGER;
-- Tasks paused before this (0.20.0) had no time kept: they carry on at the next
-- start, unless the status bar shows their limit still used up (then at its reset).
UPDATE delegations SET resume_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE status = 'paused';
