-- ADR 0089: a machine may start with a clock that is ahead, after a power cut for instance. What was written then lies in the
-- future once the clock is right again, and would look young for as long. More than two minutes ahead it does not count.
CREATE OR REPLACE VIEW access_group_everybody AS
SELECT m.id, m.group_id, m.user_id, m.node_id
  FROM access_group_members m JOIN access_groups g ON g.id = m.group_id
 WHERE g.provider_group IS NULL
UNION ALL
SELECT ('agp-' || md5(p.group_id || '/' || p.user_id))::varchar(64), p.group_id, p.user_id, NULL::varchar(64)
  FROM provider_group_people p
  JOIN access_groups g ON g.id = p.group_id AND g.provider_group IS NOT NULL
  JOIN organization_oidc_configs c ON c.id = p.config_id AND c.organization_id = g.organization_id
 WHERE p.inside AND c.enabled AND c.strict
   AND c.groups_answered_at BETWEEN NOW() - INTERVAL '24 hours' AND NOW() + INTERVAL '2 minutes';
