-- When a delegation's answer reached the majordomo. A plan only counts as
-- chosen once its report (for a group, the comparison of all of them) got
-- there and the person replied after it; reports lost to a quit or a failed
-- send are sent again on the next start.
ALTER TABLE delegations ADD COLUMN reported_at INTEGER;
-- Everything before this was handled the old way: don't send it again.
UPDATE delegations SET reported_at = COALESCE(finished_at, created_at);
