-- Time away (ME-152): when the person comes back to the app after more than
-- the idle cutoff, the app asks whether to count the time they were away (at
-- most AWAY_MAX_MS of it). What they count is ordinary activity with source
-- 'away' (022), so how much of a time away is counted, and on which issues,
-- comes from those rows rather than being stored here too.

-- The last moment the person was seen using the app (at most one row).
CREATE TABLE presence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE time_away (
  id TEXT PRIMARY KEY,
  start_at INTEGER NOT NULL, -- the person was last seen
  end_at INTEGER NOT NULL, -- they came back
  -- Answered: "Not work", or all of it counted. Null: still asked about.
  answered_at INTEGER
);
CREATE INDEX time_away_open ON time_away(answered_at);
