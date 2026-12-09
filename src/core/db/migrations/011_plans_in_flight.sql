-- Plans count toward a room's limit on issues in flight too
-- (DelegationRepo.issuesInFlight), and so do plans with no issue yet.

-- A plan with no issue: what it counts as until it gets an issue (then the
-- column is cleared and issue_json set) or is released (cleared). Null on
-- everything else.
ALTER TABLE delegations ADD COLUMN draft TEXT;

-- Nothing starts counting from before this update: issues that weren't in
-- flight under the old rule (only work counted) are released now, so plans
-- already handed out on them don't count. Plans with no issue from before have
-- no draft, so they don't count either. Every issue the majordomo handed out
-- gets a row first, so it can be released.
INSERT OR IGNORE INTO issues (id, title, url)
  SELECT json_extract(issue_json, '$.id'), json_extract(issue_json, '$.title'), json_extract(issue_json, '$.url')
  FROM delegations
  WHERE issue_json IS NOT NULL AND json_extract(issue_json, '$.id') IS NOT NULL
    AND json_extract(issue_json, '$.title') IS NOT NULL AND json_extract(issue_json, '$.url') IS NOT NULL;

-- The old rule, as it was in 009's DelegationRepo.issuesInFlight.
CREATE TEMP TABLE was_in_flight AS
  SELECT w.issue_id
  FROM (
    SELECT d.worker_agent_id, d.created_at,
      json_extract(d.issue_json, '$.id') AS issue_id,
      ROW_NUMBER() OVER (
        PARTITION BY json_extract(d.issue_json, '$.id') ORDER BY d.created_at DESC, d.rowid DESC
      ) AS n
    FROM delegations d
    WHERE d.phase = 'work' AND d.status <> 'failed' AND d.issue_json IS NOT NULL
  ) w JOIN agents a ON a.id = w.worker_agent_id
  WHERE w.n = 1 AND w.issue_id IS NOT NULL AND a.room_id IS NOT NULL
    AND w.created_at > COALESCE((SELECT MAX(e.completed_at) FROM issue_entries e WHERE e.issue_id = w.issue_id), -1)
    AND w.created_at > COALESCE((SELECT i.released_at FROM issues i WHERE i.id = w.issue_id), -1);

UPDATE issues SET released_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  WHERE id NOT IN (SELECT issue_id FROM was_in_flight);

DROP TABLE was_in_flight;
