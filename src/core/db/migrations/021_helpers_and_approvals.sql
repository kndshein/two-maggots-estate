-- Helpers for urgent work (ME-162): an agent made beyond its room's crew for
-- an issue that's Urgent in Linear, while the crew was busy. It takes work on
-- that issue only, and is archived once the issue is done or released. Null
-- for every other agent.
ALTER TABLE agents ADD COLUMN helper_for TEXT;

-- Later steps of an issue the person approved (ME-162): merging its PR, a
-- release. Recorded when the majordomo closes a decision with the person's
-- quoted words, which name each step (or the decision's question does).
-- Which message and decision it came from is kept, not the words again, nor
-- the issue and room: those are the decision's own (needs_you), and needs_you
-- rows are never deleted.
CREATE TABLE issue_approvals (
  step TEXT NOT NULL CHECK (step IN ('merge', 'release')),
  decision_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX issue_approvals_decision ON issue_approvals (decision_id);
