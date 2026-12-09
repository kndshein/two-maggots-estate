-- Offers to archive agents are per room now, for the agents beyond its crew
-- (the 'crew' kind), not per done issue ('tidy'). Open offers of the old kind
-- are closed: the app makes a new one where a room has agents to spare.
UPDATE needs_you
  SET resolved_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
  WHERE kind = 'tidy' AND resolved_at IS NULL;
