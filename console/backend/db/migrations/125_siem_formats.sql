-- The page offered LEEF, which the server refused.
ALTER TABLE audit_siem_destinations DROP CONSTRAINT IF EXISTS audit_siem_destinations_format_check;
ALTER TABLE audit_siem_destinations ADD CONSTRAINT audit_siem_destinations_format_check
    CHECK (format IN ('rfc5424', 'json_nd', 'cef', 'leef'));
