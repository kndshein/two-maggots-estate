-- Agents run in auto mode now: a classifier approves their tool calls and asks
-- only when it can't tell. Agents on the old ask-every-time default (the
-- majordomo too) move to it; plan and accept-edits were chosen on purpose, so
-- they stay. New agents get their mode from the app (DEFAULT_PERMISSION_MODE),
-- not from the column's default, which SQLite can't change in place.
UPDATE agents SET permission_mode = 'auto' WHERE permission_mode = 'default';
