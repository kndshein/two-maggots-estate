-- What the majordomo still has to be told of the agents' work: kept until the
-- turn in which it read it ends, so a quit, a crash or a failed send loses
-- neither a question for the person nor what they told an agent themselves.
CREATE TABLE lead_news (
  id TEXT PRIMARY KEY,
  body_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- How far into an agent's chat the majordomo has been told (PassedOn).
ALTER TABLE agents ADD COLUMN passed_on_json TEXT;
-- All of what's there already counts as told: it was, or it's too old to tell.
UPDATE agents SET passed_on_json = json_object(
  'wrote', (SELECT id FROM messages WHERE agent_id = agents.id
    AND json_extract(CASE WHEN json_valid(body_json) THEN body_json END, '$.type') = 'user'
    AND COALESCE(json_extract(CASE WHEN json_valid(body_json) THEN body_json END, '$.from'), '') = ''
    ORDER BY created_at DESC, rowid DESC LIMIT 1),
  'said', (SELECT id FROM messages WHERE agent_id = agents.id
    AND json_extract(CASE WHEN json_valid(body_json) THEN body_json END, '$.type') = 'assistant'
    ORDER BY created_at DESC, rowid DESC LIMIT 1),
  'answered', json_array());
