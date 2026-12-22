-- ============================================================================
-- Migration 080: the name a pre-auth key gives the device it enrols
-- ============================================================================
--
-- A node says nothing about its own name, so every device that joined with a key was
-- listed as "Go-Node-" and eight characters of its public key. The administrator who
-- creates the key knows which machine it is for: the key now carries that name.
--
-- NULL keeps the old behaviour, which is also what a fleet token and older keys do.

ALTER TABLE preauth_keys ADD COLUMN IF NOT EXISTS device_name TEXT;
