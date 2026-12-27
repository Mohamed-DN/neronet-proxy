-- Whoever is let into a service by a group, or with everybody, does not wait for it any more (ADR 0053, ADR 0082). By a
-- grant of their own the service answers the request itself, with the name of who decided.
CREATE OR REPLACE FUNCTION answer_requests_by_group() RETURNS TRIGGER AS $$
BEGIN
    UPDATE service_requests r SET status = 'approved', decided_at = NOW()
      FROM service_admissions a
     WHERE r.status = 'pending' AND a.service_id = r.service_id
       AND (a.subject = 'everyone' OR (a.group_id IS NOT NULL AND a.user_id = r.user_id))
       AND (a.expires_at IS NULL OR a.expires_at > NOW());
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_grant_answers ON service_grants;
CREATE TRIGGER trg_grant_answers AFTER INSERT OR UPDATE ON service_grants
    FOR EACH STATEMENT EXECUTE FUNCTION answer_requests_by_group();
DROP TRIGGER IF EXISTS trg_member_answers ON access_group_members;
CREATE TRIGGER trg_member_answers AFTER INSERT ON access_group_members
    FOR EACH STATEMENT EXECUTE FUNCTION answer_requests_by_group();
DROP TRIGGER IF EXISTS trg_provider_answers ON provider_group_people;
CREATE TRIGGER trg_provider_answers AFTER INSERT OR UPDATE ON provider_group_people
    FOR EACH STATEMENT EXECUTE FUNCTION answer_requests_by_group();
-- Those that a group has answered already.
UPDATE service_requests r SET status = 'approved', decided_at = NOW()
  FROM service_admissions a
 WHERE r.status = 'pending' AND a.service_id = r.service_id
   AND (a.subject = 'everyone' OR (a.group_id IS NOT NULL AND a.user_id = r.user_id))
   AND (a.expires_at IS NULL OR a.expires_at > NOW());
