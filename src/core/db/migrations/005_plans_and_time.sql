-- Plan first, then work: a delegation is a plan (any engine) or work (Claude
-- only). Plans asked of several agents at once share a plan_group. A task can
-- name the Linear issue it's for (issue_json), and started_at records when the
-- agent actually started on it, for the time logged to Harvest per issue.

ALTER TABLE delegations ADD COLUMN phase TEXT NOT NULL DEFAULT 'work';
ALTER TABLE delegations ADD COLUMN plan_group TEXT;
ALTER TABLE delegations ADD COLUMN issue_json TEXT;
ALTER TABLE delegations ADD COLUMN started_at INTEGER;
ALTER TABLE delegations ADD COLUMN time_reported INTEGER NOT NULL DEFAULT 0;
CREATE INDEX delegations_group ON delegations(plan_group);
