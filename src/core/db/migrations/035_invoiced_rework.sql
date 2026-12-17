-- ME-224: desk rework that takes time off a logged issue's Harvest entry
-- (reworkDesk), which may have been invoiced, so the time stays there.
-- kept_ms: of a logged desk rework row taking time off, how much stayed on
--   its entry (the majordomo reported it invoiced, harvest_logged).
-- claim: the issue whose counted time took the desk time (or gave it back),
--   if any: it gives up what an invoiced entry kept (IssueTimeRepo.settle).
-- instead_of: on desk rework that gives up such kept time, the issue whose
--   entry kept it, so each minute bills once.
ALTER TABLE issue_time ADD COLUMN kept_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issue_time ADD COLUMN claim TEXT;
ALTER TABLE issue_time ADD COLUMN instead_of TEXT;
