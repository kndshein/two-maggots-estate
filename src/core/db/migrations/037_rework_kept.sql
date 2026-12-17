-- ME-224: desk rework that settle moved onto an entry whose take-off was kept
-- as invoiced (time put back that Harvest has still, so it isn't logged
-- again). Marked, so a report that the entry wasn't invoiced after all can
-- move it back to be logged (IssueTimeRepo.unkeep).
ALTER TABLE issue_time ADD COLUMN kept_onto INTEGER NOT NULL DEFAULT 0;

-- The desk time each entry's runs billed as it was logged (per local day, in
-- ms): what a later change to the person's time rebills against, so a change
-- that didn't rebill is caught up by the next instead of shifting every one
-- after it (TimeKeeper.bill). Entries from before are given what their runs
-- bill now, less the desk rework since (backfillLoggedDesk): nothing bills anew.
ALTER TABLE issue_entries ADD COLUMN desk_json TEXT NOT NULL DEFAULT '{}';
-- migrate: step
