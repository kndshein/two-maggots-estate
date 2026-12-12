-- ME-135: the majordomo's app tool calls now save the agents and rooms they
-- acted on by id (agentIds, roomIds), and the room page goes by those alone,
-- since names were reused (five agents have been Pip). This fills them in on
-- the calls made before, once, by what each call named: a task by its agent
-- (first, as the tools went by it over an agent); an agent by id, or by the
-- one agent of that name alive at the time; a room by id, or by the one room
-- with that name now (rooms keep no record of earlier names). Reports from
-- agents saved without their ids (fromAgentIds) get them by name the same way.
-- Anything that matches no one, or more than one, is left as it was; agents of
-- removed rooms went with them, so they aren't counted. Names are compared
-- case-blind for ASCII letters only (SQLite's lower). read_chat calls are left
-- out: they only look at an agent.

CREATE TEMP TABLE lead_calls AS
SELECT m.id, m.body_json, m.created_at
FROM messages m
JOIN agents l ON l.id = m.agent_id AND l.role = 'lead'
WHERE json_extract(m.body_json, '$.type') = 'tool'
  AND json_extract(m.body_json, '$.tool') LIKE 'mcp\_\_estate\_\_%' ESCAPE '\'
  AND json_extract(m.body_json, '$.tool') <> 'mcp__estate__read_chat';

-- The agent of a task the call named.
UPDATE messages
SET body_json = json_set(messages.body_json, '$.agentIds', json_array(d.worker_agent_id))
FROM lead_calls c
JOIN delegations d ON d.id = json_extract(c.body_json, '$.input.delegationId')
JOIN agents a ON a.id = d.worker_agent_id
WHERE messages.id = c.id
  AND json_extract(messages.body_json, '$.agentIds') IS NULL;

-- An agent the call named, if it named no task.
UPDATE messages
SET body_json = json_set(messages.body_json, '$.agentIds', json_array(found.agent_id))
FROM (
  SELECT c.id, MIN(a.id) AS agent_id
  FROM lead_calls c
  JOIN agents a ON a.role <> 'lead' AND (
    a.id = json_extract(c.body_json, '$.input.agent')
    OR (
      lower(a.name) = lower(trim(json_extract(c.body_json, '$.input.agent')))
      AND a.created_at <= c.created_at
      AND (a.archived_at IS NULL OR a.archived_at >= c.created_at)
    )
  )
  GROUP BY c.id
  HAVING COUNT(*) = 1
) AS found
WHERE messages.id = found.id
  AND json_extract(messages.body_json, '$.agentIds') IS NULL;

-- A room the call named.
UPDATE messages
SET body_json = json_set(messages.body_json, '$.roomIds', json_array(found.room_id))
FROM (
  SELECT c.id, MIN(r.id) AS room_id
  FROM lead_calls c
  JOIN rooms r ON
    r.id = json_extract(c.body_json, '$.input.room')
    OR lower(r.name) = lower(trim(json_extract(c.body_json, '$.input.room')))
  WHERE json_extract(c.body_json, '$.roomIds') IS NULL
  GROUP BY c.id
  HAVING COUNT(*) = 1
) AS found
WHERE messages.id = found.id;

DROP TABLE lead_calls;

-- Reports to the majordomo from one agent, by its name then. (The app's own
-- messages, and older ones from several agents at once, match no one.)
UPDATE messages
SET body_json = json_set(messages.body_json, '$.fromAgentIds', json_array(found.agent_id))
FROM (
  SELECT m.id, MIN(a.id) AS agent_id
  FROM messages m
  JOIN agents l ON l.id = m.agent_id AND l.role = 'lead'
  JOIN agents a ON a.role <> 'lead'
    AND lower(a.name) = lower(trim(json_extract(m.body_json, '$.from')))
    AND a.created_at <= m.created_at
    AND (a.archived_at IS NULL OR a.archived_at >= m.created_at)
  WHERE json_extract(m.body_json, '$.type') = 'user'
    AND json_extract(m.body_json, '$.fromAgentIds') IS NULL
  GROUP BY m.id
  HAVING COUNT(*) = 1
) AS found
WHERE messages.id = found.id;
