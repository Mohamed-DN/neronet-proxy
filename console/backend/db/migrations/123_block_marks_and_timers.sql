-- The role of whoever blocked an account: an administrator does not lift what an owner decided. NULL for the platform.
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_by_role VARCHAR(32);

-- Until when somebody was an owner of an organisation. For a day afterwards their authenticator is still an owner's.
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_until TIMESTAMPTZ;

-- Whoever is kept out cannot check in or take a deletion back, so their timers do not run meanwhile (NukeEngine.js).
-- They get their time again when the account opens, whichever way it is opened.
CREATE OR REPLACE FUNCTION give_personal_timers_their_time() RETURNS TRIGGER AS $$
BEGIN
    UPDATE dead_man_switch
       SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second'
     WHERE user_id = NEW.id AND switch_tier = 'personal_user' AND status = 'active';
    IF NEW.scheduled_deletion_at < NOW() + INTERVAL '7 days' THEN
        NEW.scheduled_deletion_at := NOW() + INTERVAL '7 days';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS users_personal_timers ON users;
CREATE TRIGGER users_personal_timers BEFORE UPDATE OF status ON users
    FOR EACH ROW WHEN (OLD.status <> 'active' AND NEW.status = 'active')
    EXECUTE FUNCTION give_personal_timers_their_time();
