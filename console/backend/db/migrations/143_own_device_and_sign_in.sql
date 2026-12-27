-- ADR 0088: a device that is confirmed while somebody else signs in on it stays confirmed for nobody. Both hold the row of the
-- device now, so the second one sees what the first one did.
CREATE OR REPLACE FUNCTION end_own_device_by_session() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.revoked_at IS NULL THEN
        PERFORM 1 FROM nodes WHERE id = NEW.node_id FOR NO KEY UPDATE;
    END IF;
    DELETE FROM own_devices WHERE node_id = NEW.node_id
       AND (CASE WHEN NEW.revoked_at IS NULL THEN user_id <> NEW.user_id ELSE user_id = NEW.user_id AND NEW.banned
            AND NEW.revoked_reason IS DISTINCT FROM 'superseded' END);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
