-- ADR 0097: the keys of stand-ins that an administrator replaced. What such a one alone closed is over. Only ever added to.
ALTER TABLE stand_in ADD COLUMN IF NOT EXISTS retired_keys TEXT[] NOT NULL DEFAULT '{}';
