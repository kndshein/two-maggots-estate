-- The agent that was only waiting then, on work it ran in the background or on
-- a command holding its turn open (ME-186); null: it was working. If that turns
-- out to be a server, the time since it started listening comes off these rows.
-- Waiting time from before this isn't told apart, and stays as it is.
ALTER TABLE issue_time ADD COLUMN waiting_agent TEXT;
