-- ME-224: the desk time Undo of "At my desk" took off a time away still
-- asked about (JSON spans). Logged entries may keep what it billed (invoiced),
-- so the person's next answer is billed against it as they had it
-- (TimeKeeper.answering): what that answer takes is its claim.
ALTER TABLE time_away ADD COLUMN desk_undone_json TEXT;
