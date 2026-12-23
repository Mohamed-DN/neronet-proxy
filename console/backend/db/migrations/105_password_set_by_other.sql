-- When somebody else last chose the password of an account. Gone once the person chooses their own: until then two people
-- can sign in as them, and they are told so (ADR 0056).
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set_by_other_at TIMESTAMPTZ;
