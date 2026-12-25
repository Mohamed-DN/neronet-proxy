-- ADR 0071: somebody lost the password of their space, or never got it, and waits for a new one. Only the owner of the file
-- server makes it, so this is a note for whoever runs the network, and gone when it is done.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS password_asked_at TIMESTAMPTZ;
