-- Tasks the person let go of (ME-125): a run of failed tasks keeps its agent
-- from new ones until a turn succeeds or the person lets them go. Set only on
-- tasks that had ended; null for the rest.
ALTER TABLE delegations ADD COLUMN released_at INTEGER;
