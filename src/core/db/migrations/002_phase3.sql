-- Phase 3: how each agent asks before using tools.

ALTER TABLE agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default';
