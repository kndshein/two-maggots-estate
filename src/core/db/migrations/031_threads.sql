-- Threads (ME-224): one place for each topic, about a Linear issue or about
-- anything else (then with a title, and a room, of its own). Every ask
-- (needs_you row) is in one, and message_links say which messages are in which
-- thread, ask which asks, and which reports fold under which message.
-- Runs in one transaction with the backfill (threads-backfill.ts), at the step
-- line below: before it, the new tables; after it, the old ones go.

-- migrate: foreign keys off
-- migrate: back up first

-- An issue's title and room aren't kept here: they're the issue's (issues, and
-- where it's in flight or queued). room_id has no foreign key: what a thread
-- was about still holds once its room is gone. A crew thread (crew = 1) is a
-- room's, where its crew offers are asked: one per room, with no title of its
-- own (it's shown from the room's name as it is now) and no issue.
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  issue_id TEXT UNIQUE REFERENCES issues(id),
  title TEXT,
  room_id TEXT,
  crew INTEGER NOT NULL DEFAULT 0 CHECK (crew IN (0, 1)),
  created_at INTEGER NOT NULL,
  CHECK (CASE WHEN crew = 1
    THEN issue_id IS NULL AND title IS NULL AND room_id IS NOT NULL
    ELSE (issue_id IS NULL) <> (title IS NULL) END),
  CHECK (issue_id IS NULL OR room_id IS NULL)
);
CREATE UNIQUE INDEX threads_crew ON threads(room_id) WHERE crew = 1;

ALTER TABLE needs_you ADD COLUMN thread_id TEXT;

-- The thread the majordomo named for a task with no issue (a plan with none
-- yet, a question): one with an issue is in its issue's, so it's not kept
-- twice, and it goes once the task gets its issue. Old tasks have none.
ALTER TABLE delegations ADD COLUMN thread_id TEXT REFERENCES threads(id);
CREATE TRIGGER delegations_issue_takes_thread AFTER UPDATE OF issue_json ON delegations
  WHEN NEW.issue_json IS NOT NULL AND NEW.thread_id IS NOT NULL
BEGIN
  UPDATE delegations SET thread_id = NULL WHERE id = NEW.id;
END;

-- seq is never used again (AUTOINCREMENT), so a link made in place of one
-- removed still counts as made later. message_id and under have no foreign
-- key: a link may name a message from any chat.
CREATE TABLE message_links_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('in', 'asks', 'updates', 'answers', 'settles', 'details')),
  thread_id TEXT REFERENCES threads(id),
  ask_id TEXT REFERENCES needs_you(id),
  under TEXT,
  part_start INTEGER,
  part_end INTEGER,
  at INTEGER NOT NULL,
  CHECK ((thread_id IS NOT NULL) + (ask_id IS NOT NULL) + (under IS NOT NULL) = 1),
  CHECK (CASE role WHEN 'in' THEN thread_id WHEN 'details' THEN under ELSE ask_id END IS NOT NULL),
  CHECK ((part_start IS NULL) = (part_end IS NULL)),
  CHECK (part_start IS NULL OR (role = 'in' AND part_start <= part_end))
);
-- "Unless the same link is there already" (ThreadLinkRepo.add): the same
-- message, role and target. Its part isn't what makes it the same. Made here,
-- before the backfill, which keeps one of the old links that come out the
-- same, as this keys them (it stays with the table when it's renamed). The old table's
-- index of that name goes first; the old table goes after the backfill.
DROP INDEX message_links_once;
CREATE UNIQUE INDEX message_links_once
  ON message_links_new (message_id, role, COALESCE(thread_id, ''), COALESCE(ask_id, ''), COALESCE(under, ''));

-- migrate: step

-- Every ask is in a thread now, and is one of these kinds: the majordomo's
-- decisions are questions, what it wants the person to know is a notice, and
-- errors and finished turns aren't kept as cards.
CREATE TABLE needs_you_new (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN ('question', 'permission', 'crew', 'notice')),
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
INSERT INTO needs_you_new (id, agent_id, thread_id, kind, payload_json, created_at, resolved_at)
  SELECT id, agent_id, thread_id, kind, payload_json, created_at, resolved_at FROM needs_you ORDER BY rowid;
DROP TABLE needs_you;
ALTER TABLE needs_you_new RENAME TO needs_you;
CREATE INDEX needs_you_open ON needs_you (resolved_at, created_at);
CREATE INDEX needs_you_thread ON needs_you (thread_id, created_at);

DROP TABLE message_links;
ALTER TABLE message_links_new RENAME TO message_links;
CREATE INDEX message_links_thread ON message_links (thread_id);
CREATE INDEX message_links_ask ON message_links (ask_id);
CREATE INDEX message_links_under ON message_links (under);

-- Which majordomo error the person dismissed is kept in settings, under
-- DISMISSED_ERROR_KEY (src/core/db/index.ts): one message id, no table.
