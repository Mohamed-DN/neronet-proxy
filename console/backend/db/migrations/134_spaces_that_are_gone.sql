-- ADR 0071: what an administrator has to know of a space that the file server no longer has, or whose person is gone.
ALTER TABLE spaces
    -- Since when the file server leaves it out of its list. NULL while it is there, or was never told.
    ADD COLUMN IF NOT EXISTS missing_at TIMESTAMPTZ,
    -- The name of the person, written down when their account is deleted.
    ADD COLUMN IF NOT EXISTS person_name VARCHAR(255);
