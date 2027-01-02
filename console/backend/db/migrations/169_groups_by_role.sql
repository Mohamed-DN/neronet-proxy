-- ADR 0106: two groups of every organisation follow the roles, 'admins' its owners and administrators and 'users' all of its
-- members. Nobody is stored in them: who is in one is read from the memberships, so a role taken away closes at once, also for
-- a release before this one, which reads the same view.
ALTER TABLE access_groups ADD COLUMN IF NOT EXISTS follows VARCHAR(6) CHECK (follows IN ('admins', 'users'));
ALTER TABLE access_groups DROP CONSTRAINT IF EXISTS access_groups_one_source;
ALTER TABLE access_groups ADD CONSTRAINT access_groups_one_source CHECK (follows IS NULL OR provider_group IS NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_groups_follows ON access_groups (organization_id, follows) WHERE follows IS NOT NULL;

-- As in migration 145, and the third source. Whoever an older release put into such a group by hand does not count.
CREATE OR REPLACE VIEW access_group_everybody AS
SELECT m.id, m.group_id, m.user_id, m.node_id
  FROM access_group_members m JOIN access_groups g ON g.id = m.group_id
 WHERE g.provider_group IS NULL AND g.follows IS NULL
UNION ALL
SELECT ('agp-' || md5(p.group_id || '/' || p.user_id))::varchar(64), p.group_id, p.user_id, NULL::varchar(64)
  FROM provider_group_people p
  JOIN access_groups g ON g.id = p.group_id AND g.provider_group IS NOT NULL
  JOIN organization_oidc_configs c ON c.id = p.config_id AND c.organization_id = g.organization_id
 WHERE p.inside AND c.enabled AND c.strict
   AND c.groups_answered_at BETWEEN NOW() - INTERVAL '24 hours' AND NOW() + INTERVAL '2 minutes'
UNION ALL
SELECT ('agf-' || md5(g.id || '/' || m.user_id))::varchar(64), g.id, m.user_id, NULL::varchar(64)
  FROM access_groups g
  JOIN memberships m ON m.organization_id = g.organization_id
  JOIN users u ON u.id = m.user_id AND u.status = 'active'
 WHERE g.follows = 'users' OR (g.follows = 'admins' AND (m.role = 'owner' OR m.role = 'admin'));

-- As in migration 142, and where a service or a rule uses a group that follows a role.
CREATE OR REPLACE FUNCTION bump_rules_for_groups() RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME IN ('access_group_members', 'own_devices', 'provider_group_people')
       OR EXISTS (SELECT 1 FROM access_group_members) OR EXISTS (SELECT 1 FROM own_devices)
       OR EXISTS (SELECT 1 FROM provider_group_people WHERE inside)
       OR EXISTS (SELECT 1 FROM access_groups g WHERE g.follows IS NOT NULL
                     AND (EXISTS (SELECT 1 FROM service_grants s WHERE s.group_id = g.id)
                          OR EXISTS (SELECT 1 FROM acl_rules r WHERE g.id IN (r.source_group_id, r.destination_group_id)))) THEN
        PERFORM hold_mesh_versions();
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl';
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_a_groups_role ON memberships;
CREATE CONSTRAINT TRIGGER trg_a_groups_role AFTER UPDATE OF role ON memberships
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role)
    EXECUTE FUNCTION bump_rules_for_groups();

-- As in migration 144: whoever a new role lets in does not wait any more.
DROP TRIGGER IF EXISTS trg_role_answers ON memberships;
CREATE TRIGGER trg_role_answers AFTER INSERT OR UPDATE OF role ON memberships
    FOR EACH STATEMENT EXECUTE FUNCTION answer_requests_by_group();
