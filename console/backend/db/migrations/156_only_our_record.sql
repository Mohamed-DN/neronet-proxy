-- ADR 0092: what the CAA records alone say, apart from every other problem of the certificate. Written only by a look that read them.
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS only_ours_for VARCHAR(255);
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS caa_read_at TIMESTAMPTZ;
-- Nobody could read them for days while a link ran.
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS caa_too_old BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE door_certificates SET only_ours_for = name, caa_read_at = NOW()
 WHERE chain IS NOT NULL AND problem IS NULL AND other_records = '{}' AND accepted_records IS NULL AND caa_read_at IS NULL;

DROP TRIGGER IF EXISTS links_certificate ON door_certificates;
CREATE TRIGGER links_certificate AFTER UPDATE OF only_ours_for, caa_too_old, other_records, accepted_records ON door_certificates
    FOR EACH ROW WHEN ((OLD.only_ours_for, OLD.caa_too_old, OLD.other_records, OLD.accepted_records)
                       IS DISTINCT FROM (NEW.only_ours_for, NEW.caa_too_old, NEW.other_records, NEW.accepted_records))
    EXECUTE FUNCTION links_follow_the_certificate();
