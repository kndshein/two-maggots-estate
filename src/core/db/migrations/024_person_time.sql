-- The person's time as one timeline (ME-186): each minute they're active in
-- the app lands in exactly one place. On an issue it's a row in issue_time
-- with source 'person'; everything else is in person_time.

-- Counts as exactly its span, joining nothing across a gap (see spans.ts):
-- the person's minutes before and after belong to whatever they were on then.
-- Set on the person's rows and the UAT timer's. Those from before this joined
-- across gaps, and still do.
ALTER TABLE issue_time ADD COLUMN exact INTEGER NOT NULL DEFAULT 0 CHECK (exact IN (0, 1));

-- A day's Business Operations time handed to the majordomo to log.
CREATE TABLE business_entries (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  days_json TEXT NOT NULL, -- [{client, date, hours}], one Harvest entry each
  -- When the majordomo was handed it; null: hand it over on the next start.
  sent_at INTEGER
);

CREATE TABLE person_time (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL, -- within start_at's day: a longer stretch is two rows
  -- held: waits for what the person does next, or (message_id set) for the
  --   majordomo to say what that message of theirs was about.
  -- unplaced: the majordomo didn't say, and nothing else tells.
  -- business: Business Operations, on no issue.
  place TEXT NOT NULL CHECK (place IN ('held', 'unplaced', 'business')),
  -- Business Operations for this client; null: the person's own. Until it's
  -- placed: the client of the room they read it in, should it end up as that.
  client TEXT,
  -- Until it's placed: what they had in front of them (a View: see person-time.ts).
  seen_in TEXT,
  -- Until it's placed: they left without responding after it, so no later
  -- response takes it (placeLeftover in person-time.ts).
  was_left INTEGER NOT NULL DEFAULT 0 CHECK (was_left IN (0, 1)),
  -- The person's message (or the question they answered) the time went to.
  message_id TEXT,
  entry_id TEXT REFERENCES business_entries(id), -- null until handed over
  -- For an unplaced message: the handover that asked the majordomo about it.
  asked_in TEXT REFERENCES business_entries(id)
);
CREATE INDEX person_time_open ON person_time(entry_id, place);

-- What the person responded to, and where: reading after it, in the same
-- place, goes with it if they leave without another.
CREATE TABLE person_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  given_in TEXT, -- a View, as in seen_in
  at INTEGER NOT NULL,
  -- The message to the majordomo it was, if so: given in its chat too.
  message_id TEXT,
  targets_json TEXT -- [{issueId}|{client}]; null: a message nothing is known about yet
);
CREATE INDEX person_responses_last ON person_responses(at);
CREATE INDEX person_responses_message ON person_responses(message_id);
