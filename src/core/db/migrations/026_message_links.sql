-- What each message in the majordomo's chat is about (ME-193): a decision (a
-- needs_you row), a room, or nothing in particular (both null). Roles:
--   asks     the message asked the decision
--   updates  it asked the same decision again (a follow-up; its card stays one)
--   answers  the person's answer from the decision's own Needs-you card
--   about    the majordomo says the person's message is about it (about_issue)
--   settles  the person's words the majordomo closed the decision with (decided)
-- created_at: for asks and updates, when the person could first see it asked.
-- message_id has no foreign key: the person's answer to an ask_papa question is
-- that question's needs_you row, not a message. Nor has room_id: what a message
-- was about still holds once the room is gone.
-- seq (the rowid) orders the links. Never used again, so that one made in place
-- of the newest (about_issue, said anew) still counts as made later.
CREATE TABLE message_links (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('asks', 'updates', 'answers', 'about', 'settles')),
  decision_id TEXT REFERENCES needs_you(id) ON DELETE CASCADE,
  room_id TEXT,
  created_at INTEGER NOT NULL,
  CHECK (decision_id IS NULL OR room_id IS NULL),
  CHECK (role = 'about' OR decision_id IS NOT NULL)
);
CREATE UNIQUE INDEX message_links_once
  ON message_links (message_id, role, COALESCE(decision_id, ''), COALESCE(room_id, ''));
CREATE INDEX message_links_decision ON message_links (decision_id);

-- What the messages and decisions held themselves until now moves here. A row
-- that isn't valid JSON holds nothing to move, and mustn't stop the upgrade.
INSERT OR IGNORE INTO message_links (message_id, role, decision_id, created_at)
  SELECT json_extract(payload_json, '$.messageId'), 'asks', id, created_at FROM needs_you
  WHERE kind = 'decision'
    AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.messageId') IS NOT NULL;
INSERT OR IGNORE INTO message_links (message_id, role, decision_id, created_at)
  SELECT m.id, 'answers', n.id, m.created_at FROM messages m
  JOIN needs_you n ON n.id = COALESCE(
    json_extract(CASE WHEN json_valid(m.body_json) THEN m.body_json END, '$.answering'),
    json_extract(CASE WHEN json_valid(m.body_json) THEN m.body_json END, '$.unsent.answering'));

UPDATE messages SET body_json = json_remove(body_json, '$.answering', '$.unsent.answering')
  WHERE json_extract(CASE WHEN json_valid(body_json) THEN body_json END, '$.answering') IS NOT NULL
     OR json_extract(CASE WHEN json_valid(body_json) THEN body_json END, '$.unsent.answering') IS NOT NULL;
UPDATE needs_you SET payload_json = json_remove(payload_json, '$.messageId')
  WHERE kind = 'decision'
    AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.messageId') IS NOT NULL;

-- The app's own asks to choose a plan, told apart from the majordomo's
-- questions: a follow-up on the plan updates that one.
UPDATE needs_you SET payload_json = json_set(payload_json, '$.plan', json('true'))
  WHERE kind = 'decision'
    AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.queuedId') IS NULL
    AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.question')
      LIKE 'Choose a plan for%';
