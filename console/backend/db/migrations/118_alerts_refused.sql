-- How often the push service did not take an alert (ADR 0056). Those do not count as a stop of the server cutting it off.
ALTER TABLE alerts_told ADD COLUMN IF NOT EXISTS refused SMALLINT NOT NULL DEFAULT 0;
