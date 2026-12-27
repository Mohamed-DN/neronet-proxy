-- A key for another program ends with who made it (migration 133), and that holds too when the shared sign-in says that this
-- person has no access any more (migration 138). As with the password (ProviderSessions.js), an administrator of the
-- platform and an owner of the organisation that is connected are not decided about there. Keys of such people end now.
CREATE OR REPLACE FUNCTION runs_organisation(person VARCHAR, organisation VARCHAR) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = organisation
         WHERE u.id = person AND u.status = 'active'
           AND (u.role = 'super-admin' OR m.role IN ('owner', 'admin')
                OR (u.role = 'admin' AND (m.id IS NOT NULL OR COALESCE(u.organization_id, 'org-default') = organisation)))
           AND (u.role = 'super-admin' OR u.provider_refused_at IS NULL OR NOT EXISTS (
                SELECT 1 FROM organization_oidc_configs c WHERE c.id = u.oidc_idp_id AND c.strict AND u.oidc_sub IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.user_id = u.id AND o.role = 'owner'
                                      AND o.organization_id = c.organization_id))))
$$;

DROP TRIGGER IF EXISTS connect_keys_account ON users;
CREATE TRIGGER connect_keys_account AFTER UPDATE OF status, role, organization_id, provider_refused_at ON users
    FOR EACH ROW EXECUTE FUNCTION end_connect_keys_of_maker();

UPDATE connect_keys SET ended_at = NOW(), ended_why = 'maker'
 WHERE ended_at IS NULL AND created_by IS NOT NULL AND NOT runs_organisation(created_by, organization_id);
