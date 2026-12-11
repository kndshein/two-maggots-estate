-- read_chat's search of every chat (ME-132) walks messages newest first and
-- stops once it has a page of matches; without this it scans and sorts the
-- whole table every time.
CREATE INDEX messages_created ON messages(created_at);
