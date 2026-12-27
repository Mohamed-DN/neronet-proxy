-- ADR 0071: open spaces that the file server tells of and NeroNet has no row for, as [{"number", "name"}]. They were made after the
-- backup that this database came back from.
ALTER TABLE space_providers ADD COLUMN IF NOT EXISTS unknown_spaces JSONB NOT NULL DEFAULT '[]';
