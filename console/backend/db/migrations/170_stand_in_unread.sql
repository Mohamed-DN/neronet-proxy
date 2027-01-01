-- ADR 0097: the first list of a stand-in that was not read to its end. The judge says it too, and may forget it. Null: none.
ALTER TABLE stand_in ADD COLUMN IF NOT EXISTS unread_number BIGINT;
