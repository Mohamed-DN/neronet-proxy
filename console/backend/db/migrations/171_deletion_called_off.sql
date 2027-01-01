-- ADR 0101: the day on which a person's account is deleted, called off or put later with a password that does not count. The page
-- follows that password; the earlier day, here, goes on (services/PersonalSwitch.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS kept_deletion_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_writes INTEGER NOT NULL DEFAULT 0;

-- A release before this one, after a way back, writes only the day that is shown. What it is told is the person's word: the other
-- day is void then, or it would delete an account whose owner called it off there. Ours count their writes, and so pass.
CREATE OR REPLACE FUNCTION forget_kept_deletion() RETURNS TRIGGER AS $$
BEGIN
    NEW.kept_deletion_at := NULL;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS users_kept_deletion ON users;
CREATE TRIGGER users_kept_deletion BEFORE UPDATE OF scheduled_deletion_at ON users
    FOR EACH ROW WHEN (NEW.deletion_writes = OLD.deletion_writes)
    EXECUTE FUNCTION forget_kept_deletion();

-- As in migration 161, for both days.
CREATE OR REPLACE FUNCTION give_personal_timers_their_time() RETURNS TRIGGER AS $$
BEGIN
    UPDATE dead_man_switch
       SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second',
           counted_deadline_at = NULL
     WHERE user_id = NEW.id AND switch_tier = 'personal_user' AND status = 'active';
    IF NEW.scheduled_deletion_at < NOW() + INTERVAL '7 days' THEN
        NEW.scheduled_deletion_at := NOW() + INTERVAL '7 days';
    END IF;
    IF NEW.kept_deletion_at < NOW() + INTERVAL '7 days' THEN
        NEW.kept_deletion_at := NOW() + INTERVAL '7 days';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
