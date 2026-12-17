-- ME-224: the majordomo's Done waits for the person's next input to say what
-- their time since their last input was (TimeKeeper.logHeld): the entry is
-- made at the Done, so the issue is done, but it's handed over to log only
-- then, with that time in it.
ALTER TABLE issue_entries ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
