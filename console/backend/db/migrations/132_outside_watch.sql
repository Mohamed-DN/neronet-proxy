-- ADR 0085: the device elsewhere that tells the platform's administrators when this server does not answer.
CREATE TABLE IF NOT EXISTS server_watch (
    -- One row for each device that watches. The console lets an administrator choose one.
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    node_id VARCHAR(255) UNIQUE REFERENCES nodes(id) ON DELETE SET NULL,
    -- As it was called when it was chosen, for the page when it is gone.
    node_name TEXT NOT NULL,
    -- To the millisecond, as the program reads and compares it.
    chosen_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    -- Its last heartbeat with a report, which a new registration does not move.
    heard_at TIMESTAMPTZ,
    ready BOOLEAN NOT NULL DEFAULT FALSE,
    ended_at TIMESTAMPTZ,
    -- The server stops on purpose until then.
    quiet_until TIMESTAMPTZ,
    trial_id TEXT,
    trial_by VARCHAR(255) REFERENCES users(id) ON DELETE SET NULL,
    trial_asked_at TIMESTAMPTZ,
    trial_sent INTEGER,
    trial_of INTEGER
);
CREATE INDEX IF NOT EXISTS server_watch_trial_by ON server_watch (trial_by);

-- The administrator trusted this device in these hands. Blocked, held, or with another person or organisation it is another one.
CREATE OR REPLACE FUNCTION end_server_watch() RETURNS TRIGGER AS $$
BEGIN
    UPDATE server_watch SET ended_at = NOW() WHERE node_id = OLD.id AND ended_at IS NULL;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS nodes_end_server_watch ON nodes;
CREATE TRIGGER nodes_end_server_watch AFTER UPDATE ON nodes FOR EACH ROW
    WHEN ((NEW.is_quarantined AND NOT OLD.is_quarantined)
          OR (NEW.admission_hold IS NOT NULL AND OLD.admission_hold IS NULL)
          OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
          OR NEW.person_user_id IS DISTINCT FROM OLD.person_user_id
          OR NEW.user_id IS DISTINCT FROM OLD.user_id
          OR NEW.compartment_id IS DISTINCT FROM OLD.compartment_id)
    EXECUTE FUNCTION end_server_watch();

-- Whether the watch told of it, and who could not reach the server when it was not off itself.
ALTER TABLE server_stops ADD COLUMN IF NOT EXISTS told_outside BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE server_stops ADD COLUMN IF NOT EXISTS seen_by TEXT;
