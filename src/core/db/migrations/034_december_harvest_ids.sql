-- ME-224: the December 2026 correction (december-harvest.ts). Each issue
-- entry's December days become what Harvest has once the person sets it to
-- the December list, with the Harvest entry's id, so rework goes onto it. Only
-- the entries the correction came from (those in its database then). The list
-- is read from december-2026-correction.json in the data folder, beside the
-- database (format in december-harvest.ts). Without it, or on any other
-- database, it isn't run or marked applied, and says why (migrate's onSkip).
-- migrate: back up first

-- migrate: step
