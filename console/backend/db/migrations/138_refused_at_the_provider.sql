-- When the shared sign-in last said that a connected person has no access any more. While it is set, their password here
-- is no way in either, also where the owner lets connected people use it. A yes from there clears it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS provider_refused_at TIMESTAMPTZ;
