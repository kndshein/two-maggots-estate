-- What each dev server was started as (ME-202): its program and whole command
-- line, as a process scan shows them. After a crash, a row's pid is stopped
-- only if it still runs these; a pid Windows gave to another process doesn't.
-- Rows from before stay null and are only forgotten.
ALTER TABLE dev_servers ADD COLUMN executable TEXT;
ALTER TABLE dev_servers ADD COLUMN command_line TEXT;
