-- ME-224, model D (see src/core/time/spans.ts): the person's time on a thread
-- with no issue, gaps they say they were at their desk for, the UAT question
-- after a time away, and threads billed to their room's client.
-- migrate: back up first
-- migrate: foreign keys off

-- person_time.place gains two places, so the table is rebuilt (SQLite can't
-- change a CHECK in place). Every row is kept as it was.
-- thread: time on a thread with no issue (thread_id): held, so no agent
--   bills it, and moved onto the issue if the thread gets one; with none by
--   the day's end, it's loose.
-- desk: a gap the person said they were at their desk for (from a time away):
--   present, not hands-on, so agents running then bill (spans.ts deskTime).
--   Also a gap between inputs too long to count on the page he was on
--   (HANDS_ON_JOIN_MS) but short enough that he was still present.
-- loose: present on no issue (the estate's pages, a reading nothing claimed):
--   desk time too, split across the issues agents ran on then.
CREATE TABLE person_time_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  place TEXT NOT NULL CHECK (place IN ('held', 'unplaced', 'business', 'thread', 'desk', 'loose')),
  client TEXT,
  seen_in TEXT,
  was_left INTEGER NOT NULL DEFAULT 0 CHECK (was_left IN (0, 1)),
  message_id TEXT,
  entry_id TEXT REFERENCES business_entries(id),
  asked_in TEXT REFERENCES business_entries(id),
  thread_id TEXT REFERENCES threads(id),
  CHECK ((place = 'thread') = (thread_id IS NOT NULL))
);
INSERT INTO person_time_new (id, start_at, end_at, place, client, seen_in, was_left, message_id, entry_id, asked_in)
  SELECT id, start_at, end_at, place, client, seen_in, was_left, message_id, entry_id, asked_in FROM person_time;
DROP TABLE person_time;
ALTER TABLE person_time_new RENAME TO person_time;
CREATE INDEX person_time_open ON person_time(entry_id, place);
CREATE INDEX person_time_thread ON person_time(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX person_time_end ON person_time(end_at);

-- The person's presence from before person_time, from their messages
-- (presence-backfill.ts): runs from then not logged yet bill by it.
-- migrate: step

-- When the person answered whether a stretch of the UAT timer with no input
-- in the app was testing (kept, or cut back to their last input). Null: not
-- asked, or not yet answered.
ALTER TABLE time_away ADD COLUMN uat_answered_at INTEGER;

-- The majordomo's tag: the person's time on this thread (with no issue) is
-- their room's client's Business Operations, not coordination.
ALTER TABLE threads ADD COLUMN bill_client INTEGER NOT NULL DEFAULT 0 CHECK (bill_client IN (0, 1));

CREATE INDEX issue_time_end ON issue_time(end_at) WHERE kind = 'activity';
