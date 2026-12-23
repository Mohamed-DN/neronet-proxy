-- An account that belongs to no organisation any more is suspended, because an account without one counts as a member
-- of the default organisation. This says that the removal did it, so that adding the person again undoes it, and
-- that a suspension an administrator decided is not undone that way.
ALTER TABLE users ADD COLUMN IF NOT EXISTS removed_from_organization_id VARCHAR(64);
