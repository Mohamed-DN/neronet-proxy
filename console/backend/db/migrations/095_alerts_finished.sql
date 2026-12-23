-- ADR 0056: an alert the server was stopped in the middle of is told once more.

-- NULL while an alert is on its way. What was told before this column existed counts as finished.
ALTER TABLE alerts_told ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE alerts_told ALTER COLUMN finished_at DROP DEFAULT;
-- How often it was started without an end, so that a server that keeps stopping does not keep ringing.
ALTER TABLE alerts_told ADD COLUMN IF NOT EXISTS tries SMALLINT NOT NULL DEFAULT 1;
