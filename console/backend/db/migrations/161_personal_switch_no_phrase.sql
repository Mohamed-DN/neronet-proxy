-- ADR 0101: a person's own dead man's switch takes no passphrase. The column held what opened it, readable; it stays, empty, so
-- that a release before this one still runs.
UPDATE dead_man_switch SET steganography_secret = NULL WHERE switch_tier = 'personal_user' AND steganography_secret IS NOT NULL;

-- Whether the password step of this sign-in counts as a check-in of that switch once the second factor is given. Off unless
-- said, also for what a release before this one writes.
ALTER TABLE console_mfa_challenges ADD COLUMN IF NOT EXISTS checks_in BOOLEAN NOT NULL DEFAULT FALSE;

-- The deadline of a person's switch that acts, where it is not the one that is shown (services/PersonalSwitch.js), and
-- whether the check-ins of a session count.
ALTER TABLE dead_man_switch ADD COLUMN IF NOT EXISTS counted_deadline_at TIMESTAMPTZ;
ALTER TABLE console_sessions ADD COLUMN IF NOT EXISTS checks_in BOOLEAN NOT NULL DEFAULT TRUE;

-- What a person signs in with and does not count, because it was made with something that does not.
ALTER TABLE users ADD COLUMN IF NOT EXISTS does_not_count TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE passkeys ADD COLUMN IF NOT EXISTS checks_in BOOLEAN NOT NULL DEFAULT TRUE;

-- As in migration 123: whoever was kept out gets their whole time again, of both.
CREATE OR REPLACE FUNCTION give_personal_timers_their_time() RETURNS TRIGGER AS $$
BEGIN
    UPDATE dead_man_switch
       SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second',
           counted_deadline_at = NULL
     WHERE user_id = NEW.id AND switch_tier = 'personal_user' AND status = 'active';
    IF NEW.scheduled_deletion_at < NOW() + INTERVAL '7 days' THEN
        NEW.scheduled_deletion_at := NOW() + INTERVAL '7 days';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
