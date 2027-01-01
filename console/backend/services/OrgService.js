const AccountHome = require('./AccountHome');
const { v4: uuidv4 } = require('uuid');
const { getPgPool, transaction } = require('../db/index');
const { parseEnding } = require('../utils/meshNames');
const crypto = require('node:crypto');
const { logAuditEvent } = require('../utils/audit');
const { MAX_LIFETIME_DAYS } = require('./DeviceAdmission');
const { NONE, hiddenNode, sightOf } = require('./HiddenGroups');
const RoleGroups = require('./RoleGroups');

const MEMBER_ROLES = ['owner', 'admin', 'network_admin', 'auditor', 'member'];

function requireKnownRole(role) {
  if (MEMBER_ROLES.includes(role)) return;
  throw Object.assign(new Error(`role must be one of ${MEMBER_ROLES.join(', ')}`), {
    status: 400,
    code: 'unknown_role'
  });
}

// Named one by one: the row also holds awg_params and vless_params, which no answer may carry.
const ORG_COLUMNS = [
  'id',
  'name',
  'slug',
  'default_policy',
  'max_netmap_staleness_seconds',
  'created_at',
  'updated_at',
  'destroyed_at',
  'profile',
  'default_transport',
  'default_stealth_config',
  'default_daita_mode',
  'allowed_transports',
  'allowed_access_methods',
  'connection_order',
  'connection_forced',
  'members_choose_connection',
  'search_domain',
  'search_domain_since',
  'old_search_domain',
  'old_search_domain_until',
  'require_device_approval',
  'device_key_lifetime_days',
  'device_key_rotation_days',
  'device_key_rotation_since',
  'require_hybrid',
  'own_devices',
  'exit_self_service',
  'drop_enabled',
  'name_lists',
  'name_exceptions',
  'door_node_id',
  'door_since'
];
const COLUMNS_SQL = ORG_COLUMNS.join(', ');

/** For the sentence in the log: nobody knows a person by their id, which the entry holds as its target. */
async function nameOf(userId) {
  const { rows } = await getPgPool().query('SELECT username FROM users WHERE id = $1', [userId]);
  return rows[0]?.username ?? userId;
}

class OrgService {
  /**
   * List all organizations (super-admin view or member filtered)
   */
  static async listOrganizations(userId, role) {
    const pool = getPgPool();
    if (role === 'super-admin') {
      const res = await pool.query(
        `SELECT ${COLUMNS_SQL} FROM organizations WHERE destroyed_at IS NULL ORDER BY created_at ASC`
      );
      return res.rows;
    }

    const ofOrganization = ORG_COLUMNS.map((column) => 'o.' + column).join(', ');
    const res = await pool.query(
      `SELECT ${ofOrganization}, m.role AS member_role
       FROM organizations o
       JOIN memberships m ON o.id = m.organization_id
       WHERE m.user_id = $1
       ORDER BY o.created_at ASC`,
      [userId]
    );
    return res.rows;
  }

  /**
   * Get organization by ID
   */
  static async getOrganization(orgId) {
    const pool = getPgPool();
    const res = await pool.query(`SELECT ${COLUMNS_SQL} FROM organizations WHERE id = $1`, [orgId]);
    return res.rows[0] || null;
  }

  /**
   * Create a new organization
   */
  static async createOrganization(
    { name, slug, default_policy = 'deny', max_netmap_staleness_seconds = 300, profile = 'standard' },
    creator
  ) {
    if (!name) {
      throw new Error('Organization name is required');
    }
    if (!['open', 'deny'].includes(default_policy)) {
      throw new Error('Invalid default_policy: must be open or deny');
    }
    if (!['standard', 'regulated'].includes(profile)) {
      throw new Error('Invalid profile: must be standard or regulated');
    }

    const orgId = `org-${uuidv4().substring(0, 8)}`;
    const baseSlug = (slug || name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    const org = await transaction(async (client) => {
      // The unique index decides: a slug that somebody else is taking right now is waited for,
      // and the next number tried.
      let made;
      for (let counter = 0; !made; counter++) {
        const res = await client.query(
          `INSERT INTO organizations (id, name, slug, default_policy, max_netmap_staleness_seconds, profile)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (slug) DO NOTHING
           RETURNING ${COLUMNS_SQL}`,
          [
            orgId,
            name,
            counter ? `${baseSlug}-${counter}` : baseSlug,
            default_policy,
            max_netmap_staleness_seconds,
            profile
          ]
        );
        made = res.rows[0];
      }

      // If a creator user is specified, add them as the initial owner
      if (creator && creator.id) {
        const memId = `mem-${uuidv4().substring(0, 8)}`;
        await client.query(
          `INSERT INTO memberships (id, user_id, organization_id, role)
           VALUES ($1, $2, $3, 'owner')
           ON CONFLICT (user_id, organization_id) DO NOTHING`,
          [memId, creator.id, orgId]
        );
      }
      return made;
    });

    logAuditEvent({
      eventType: 'ORG_CREATE',
      organizationId: org.id,
      severity: 'info',
      actorUserId: creator?.id || 'system',
      actorUsername: creator?.username || 'system',
      targetId: orgId,
      targetType: 'organization',
      message: `Organization ${name} (${orgId}) created`
    });

    return org;
  }

  /** The host names devices need before they are in the network: of the console, and of the gateways. */
  static async outsideHosts(orgId) {
    const { rows } = await getPgPool().query(
      'SELECT profile_gateway_endpoint AS at FROM nodes WHERE organization_id = $1 AND profile_gateway_endpoint IS NOT NULL',
      [orgId]
    );
    const written = [process.env.CORS_ORIGIN, process.env.SOVEREIGN_CONTROL_PLANE_URL].join(',').split(',');
    return [...written, ...rows.map((r) => `udp://${r.at}`)]
      .map((text) => /^\w+:\/\/([^/:]+)/.exec(text.trim())?.[1].toLowerCase())
      .filter(Boolean);
  }

  /**
   * Update an organization
   */
  /**
   * Which devices with the NeroNet program cannot do the hybrid handshake (ADR 0050), and how many there are with it. Who may
   * not know that a compartment exists is not told of its devices either, not even how many (ADR 0098). `others` says to
   * everybody that there may be more, whether or not there are: no session sees every hidden group.
   */
  static async hybridDevices(orgId, sight = NONE) {
    const { rows } = await getPgPool().query(
      `SELECT COALESCE(n.name, n.id) AS name, n.id, (n.profile_gateway_endpoint IS NOT NULL) AS phones,
              'hybrid-kex-v1' = ANY(n.node_capabilities) AS hybrid
         FROM nodes n
        WHERE COALESCE(n.organization_id, 'org-default') = $1 AND n.device_kind IS DISTINCT FROM 'profile'
          AND NOT ${hiddenNode('n', '$2')}
        ORDER BY phones DESC, name`,
      [orgId, sight]
    );
    const lacking = rows.filter((r) => !r.hybrid);
    // What somebody who confirms has seen: the same word only for the same devices.
    const seen = crypto
      .createHash('sha256')
      .update(JSON.stringify(lacking.map((r) => [r.id, r.phones]).sort()))
      .digest('hex');
    const without = lacking.map(({ name, phones }) => ({ name, phones }));
    return { devices: rows.length, without, others: true, seen };
  }

  static async updateOrganization(
    orgId,
    {
      name,
      max_netmap_staleness_seconds,
      profile,
      default_transport,
      default_stealth_config,
      default_daita_mode,
      search_domain,
      require_device_approval,
      device_key_lifetime_days,
      device_key_rotation_days,
      require_hybrid
    },
    actor
  ) {
    const pool = getPgPool();
    const updates = [];
    const params = [];
    let idx = 1;

    if (name) {
      updates.push(`name = $${idx++}`);
      params.push(name);
    }
    if (max_netmap_staleness_seconds !== undefined) {
      updates.push(`max_netmap_staleness_seconds = $${idx++}`);
      params.push(Number(max_netmap_staleness_seconds));
    }
    if (profile) {
      if (!['standard', 'regulated'].includes(profile)) {
        throw new Error('Invalid profile: must be standard or regulated');
      }
      // Leaving the regulated profile turns nuke, deniability and onion back on. ADR
      // 0015 has the organisation unable to do that itself, so only the platform
      // super-admin may; tightening is open to the organisation.
      if (profile === 'standard' && actor?.role !== 'super-admin') {
        const current = await pool.query('SELECT profile FROM organizations WHERE id = $1', [orgId]);
        if (current.rows[0] && current.rows[0].profile === 'regulated') {
          const err = new Error('Only the platform super-admin can take an organization out of the regulated profile');
          err.status = 403;
          throw err;
        }
      }
      updates.push(`profile = $${idx++}`);
      params.push(profile);
    }
    if (default_transport) {
      // Only transports a node can run are accepted. OpenVPN and VLESS were accepted
      // here, stored, and ignored by every node.
      if (!['wireguard', 'amneziawg'].includes(default_transport)) {
        throw new Error('Invalid default_transport: must be wireguard or amneziawg');
      }
      updates.push(`default_transport = $${idx++}`);
      params.push(default_transport);
    }
    if (default_stealth_config !== undefined) {
      updates.push(`default_stealth_config = $${idx++}`);
      params.push(default_stealth_config ? JSON.stringify(default_stealth_config) : null);
    }
    if (default_daita_mode) {
      if (!['off', 'balanced', 'paranoid'].includes(default_daita_mode)) {
        throw new Error('Invalid default_daita_mode: must be off, balanced, or paranoid');
      }
      updates.push(`default_daita_mode = $${idx++}`);
      params.push(default_daita_mode);
    }
    if (search_domain !== undefined) {
      const ending = parseEnding(search_domain, {
        hosts: await OrgService.outsideHosts(orgId),
        mayUsePublic: actor?.role === 'super-admin'
      });
      // The names people have saved go on working for 30 days, unless this puts right what was only just written, or
      // changes nothing.
      const inUse = "COALESCE(NULLIF(search_domain, ''), slug || '.neronet')";
      const same = `${inUse} = COALESCE($${idx}::varchar, slug || '.neronet')`;
      const lately = `(search_domain_since > NOW() - INTERVAL '1 day' OR ${same})`;
      updates.push(
        `old_search_domain = CASE WHEN ${lately} THEN old_search_domain
           ELSE ${inUse} END`,
        `old_search_domain_until = CASE WHEN ${lately} THEN old_search_domain_until ELSE NOW() + INTERVAL '30 days' END`,
        `search_domain_since = CASE WHEN ${same} THEN search_domain_since ELSE NOW() END`,
        `search_domain = $${idx++}`
      );
      params.push(ending);
    }

    for (const [column, on] of Object.entries({ require_device_approval, require_hybrid })) {
      if (on === undefined) continue;
      if (typeof on !== 'boolean') {
        throw Object.assign(new Error(`${column} must be true or false`), { status: 400 });
      }
      updates.push(`${column} = $${idx++}`);
      params.push(on);
    }
    for (const [column, days] of Object.entries({ device_key_lifetime_days, device_key_rotation_days })) {
      if (days === undefined) continue;
      if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_LIFETIME_DAYS)) {
        throw Object.assign(new Error(`${column} must be null or a whole number from 1 to ${MAX_LIFETIME_DAYS}`), {
          status: 400
        });
      }
      updates.push(`${column} = $${idx++}`);
      params.push(days);
      if (column === 'device_key_rotation_days') updates.push('device_key_rotation_since = NOW()');
    }

    if (updates.length === 0) {
      return OrgService.getOrganization(orgId);
    }

    updates.push('updated_at = NOW()');
    params.push(orgId);

    const res = await pool.query(
      `UPDATE organizations SET ${updates.join(', ')} WHERE id = $${idx} RETURNING ${COLUMNS_SQL}`,
      params
    );
    if (!res.rows.length) return null;

    if (search_domain !== undefined || require_hybrid !== undefined) await require('./AclEngine').bumpNetmap();

    logAuditEvent({
      eventType: 'ORG_UPDATE',
      organizationId: res.rows[0].id,
      severity: 'info',
      actorUserId: actor?.id,
      actorUsername: actor?.username,
      targetId: orgId,
      targetType: 'organization',
      message: `Organization ${orgId} updated`
    });

    return res.rows[0] || null;
  }

  /**
   * Delete an organization (cannot delete org-default)
   */
  static async deleteOrganization(orgId, actor, { ipAddress } = {}) {
    if (orgId === 'org-default') {
      throw new Error('Cannot delete default organization');
    }

    return Boolean(await require('./AccountRemoval').deleteOrganization(orgId, actor, { ipAddress }));
  }

  /**
   * List members of an organization
   */
  static async listMembers(orgId, { factors = false } = {}) {
    const pool = getPgPool();
    const res = await pool.query(
      `SELECT m.id AS membership_id, m.role, m.created_at AS joined_at,
              u.id AS user_id, u.username, u.email, u.status, u.role AS platform_role,
              -- Who comes in through the shared sign-in, and who has a password here beside it (ADR 0069).
              c.id IS NOT NULL AS shared_sign_in, c.organization_id = m.organization_id AS role_from_provider, u.password_hash <> 'SSO_MANAGED_ACCOUNT' AS has_password,
              u.blocked_in_organization_id = $1 AS blocked_here, u.blocked_by_role = 'owner' AS blocked_by_owner
              ${factors ? ', u.totp_enabled AS has_authenticator' : ''}
       FROM memberships m
       JOIN users u ON m.user_id = u.id
       LEFT JOIN organization_oidc_configs c ON c.id = u.oidc_idp_id AND c.strict AND u.oidc_sub IS NOT NULL
       WHERE m.organization_id = $1
       ORDER BY m.created_at ASC`,
      [orgId]
    );
    return res.rows;
  }

  /** People removed from here who belong to no other organisation: they can be put back. */
  static async listRemoved(orgId) {
    const { rows } = await getPgPool().query(
      `SELECT u.id AS user_id, u.username, u.email FROM users u
        WHERE u.removed_from_organization_id = $1 AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
        ORDER BY u.username`,
      [orgId]
    );
    return rows;
  }

  /**
   * Add or invite member to an organization
   */
  static async addMember(orgId, userId, role = 'member', actor, { agreed } = {}) {
    requireKnownRole(role);

    const pool = getPgPool();
    const memId = `mem-${uuidv4().substring(0, 8)}`;
    // Whoever removes a member also ends their sessions, so nobody may take in a person who did not agree to it.
    if (actor?.role !== 'super-admin' && (await OrgService.belongsElsewhere(orgId, userId))) {
      throw Object.assign(new Error('This account is in use elsewhere: only a platform administrator can add it'), {
        status: 409,
        code: 'belongs_elsewhere'
      });
    }

    // Nobody here could lift the block, or see who set it.
    if (await OrgService.blockedElsewhere(orgId, userId)) {
      throw Object.assign(
        new Error(
          'Another organization blocked this account: a platform administrator has to open it before it is added'
        ),
        { status: 409, code: 'blocked_elsewhere' }
      );
    }

    // Adding never changes an existing member's role; updateMemberRole does, under
    // its own permission. An upsert here let an admin re-add themselves as owner.
    const add = async (client) => {
      const added = await client.query(
        `INSERT INTO memberships (id, user_id, organization_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, organization_id) DO NOTHING
         RETURNING *`,
        [memId, userId, orgId, role]
      );
      if (added.rows.length === 0) return null;
      const { rows: moving } = await client.query(
        `SELECT id, organization_id, totp_secret FROM users
          WHERE id = $1 AND (organization_id IS NULL OR removed_from_organization_id IS NOT NULL) FOR UPDATE`,
        [userId]
      );
      const seed = moving[0] && (await AccountHome.seedOf(client, moving[0]));
      // Update user's active organization_id if not set,
      // or if they belonged to none since they were removed from their last one: that also suspended the account.
      await client.query(
        `UPDATE users SET organization_id = $1, removed_from_organization_id = NULL,
                status = CASE WHEN removed_from_organization_id IS NOT NULL AND status = 'suspended'
                                   AND NOT suspended_before_removal THEN 'active' ELSE status END,
                suspended_before_removal = FALSE
          WHERE id = $2 AND (organization_id IS NULL OR removed_from_organization_id IS NOT NULL)`,
        [orgId, userId]
      );
      if (moving[0]) await AccountHome.settle(client, moving[0], orgId, seed);
      return added.rows[0];
    };
    const { result: membership, logged } = await RoleGroups.locked(() =>
      require('./EnrollmentService').transaction((client) =>
        RoleGroups.changing(client, { organizationId: orgId, userId, asks: true, agreed, sight: sightOf(actor) }, () =>
          add(client)
        )
      )
    );
    if (!membership) return null;

    logAuditEvent({
      eventType: 'ORG_MEMBER_ADD',
      organizationId: orgId,
      severity: 'info',
      actorUserId: actor?.id,
      actorUsername: actor?.username,
      targetId: userId,
      targetType: 'user',
      message: `${await nameOf(userId)} added to the organisation with the role ${role}`,
      ...(logged && { metadata: logged })
    });

    return membership;
  }

  /**
   * Whether an account is somebody's outside this organisation: a member or at work in another one, or without an
   * organisation and already used, which counts as being in the default one.
   */
  static async belongsElsewhere(orgId, userId) {
    const { rows } = await getPgPool().query(
      `SELECT 1 FROM users u WHERE u.id = $2
          AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $1)
          AND (u.role = 'super-admin'
            OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
            OR (u.removed_from_organization_id IS NULL AND COALESCE(u.organization_id, 'org-default') <> $1
              AND (u.organization_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM console_sessions s WHERE s.user_id = u.id)
                OR EXISTS (SELECT 1 FROM nodes n WHERE n.user_id = u.id))))`,
      [orgId, userId]
    );
    return rows.length > 0;
  }

  /** Whether another organisation than this one blocked an account that is no member here. */
  static async blockedElsewhere(orgId, userId) {
    const { rows } = await getPgPool().query(
      `SELECT 1 FROM users u WHERE u.id = $2 AND u.status = 'suspended' AND u.blocked_in_organization_id <> $1
          AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $1)`,
      [orgId, userId]
    );
    return rows.length > 0;
  }

  /**
   * Update member role in organization
   */
  static async updateMemberRole(orgId, userId, newRole, actor, { agreed } = {}) {
    requireKnownRole(newRole);

    // The owners are locked, so that two of them stepping down at the same moment cannot leave none.
    const change = async (client) => {
      const owners = await client.query(
        `SELECT m.user_id, u.status FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.organization_id = $1 AND m.role = 'owner' ORDER BY m.created_at, m.id FOR UPDATE OF m`,
        [orgId]
      );
      const isOwner = owners.rows.some((o) => o.user_id === userId);
      // One who is suspended cannot run the organisation.
      const another = owners.rows.some((o) => o.user_id !== userId && o.status === 'active');
      if (newRole !== 'owner' && isOwner && !another) {
        throw new Error('Cannot demote the last owner of the organization');
      }
      if (newRole !== 'owner' && isOwner) {
        await client.query('UPDATE users SET owner_until = NOW() WHERE id = $1', [userId]);
      }
      const changed = await client.query(
        `UPDATE memberships SET role = $1, updated_at = NOW()
         WHERE organization_id = $2 AND user_id = $3
         RETURNING *`,
        [newRole, orgId, userId]
      );
      return { rows: changed.rows, endedKeys: await require('./ConnectKeys').endedNow(client, orgId, userId) };
    };
    const {
      result: res,
      logged,
      broken
    } = await RoleGroups.locked(() =>
      require('./EnrollmentService').transaction((client) =>
        RoleGroups.changing(client, { organizationId: orgId, userId, asks: true, agreed, sight: sightOf(actor) }, () =>
          change(client)
        )
      )
    );
    if (!res.rows.length) return null;

    logAuditEvent({
      eventType: 'ORG_MEMBER_ROLE_CHANGE',
      organizationId: res.rows[0].organization_id,
      severity: 'info',
      actorUserId: actor?.id,
      actorUsername: actor?.username,
      targetId: userId,
      targetType: 'user',
      message: `Role of ${await nameOf(userId)} changed to ${newRole}`,
      ...((res.endedKeys.length > 0 || logged) && {
        metadata: { ...(res.endedKeys.length > 0 && { ended_keys: res.endedKeys }), ...logged }
      })
    });
    await RoleGroups.tellBroken(orgId, userId, broken);

    return { ...res.rows[0], ended_keys: res.endedKeys };
  }

  /**
   * Remove member from organization
   */
  static async removeMember(orgId, userId, actor) {
    const removed = await require('./MemberRemoval').removeMember(orgId, userId, actor);
    if (!removed) return false;
    const { hidden, unseen, ...all } = removed;
    const without = (ids) => ({
      ...all,
      held: all.held.filter((id) => !ids.includes(id)),
      kept: all.kept.filter((id) => !ids.includes(id))
    });
    // The log is read by everybody: nothing hidden goes into it, whoever removes.
    const told = without(hidden);

    logAuditEvent({
      eventType: 'ORG_MEMBER_REMOVE',
      organizationId: orgId,
      severity: 'warn',
      actorUserId: actor?.id,
      actorUsername: actor?.username,
      targetId: userId,
      targetType: 'user',
      message:
        `${await nameOf(userId)} removed from the organisation: ${told.held.length} devices now wait for approval, ` +
        `${told.kept.length} machines others depend on passed to an owner`,
      metadata: told
    });

    return without(unseen);
  }

  /**
   * Get a user's role inside an organization
   */
  static async getUserOrgRole(orgId, userId) {
    const pool = getPgPool();
    const res = await pool.query('SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2', [
      orgId,
      userId
    ]);
    return res.rows[0] ? res.rows[0].role : null;
  }

  /**
   * Get active modules for an organization
   */
  static async getOrgModules(orgId) {
    const pool = getPgPool();
    const org = await OrgService.getOrganization(orgId);
    if (!org) return [];

    const ModuleLoader = require('./ModuleLoader');
    let moduleIds = ModuleLoader.getLoadedModuleIds();
    if (!moduleIds || moduleIds.length === 0) {
      moduleIds = ['nuke', 'deniability', 'onion'];
    }

    const res = await pool.query('SELECT module_id, enabled FROM organization_modules WHERE organization_id = $1', [
      orgId
    ]);

    const explicitSettings = new Map();
    for (const row of res.rows) {
      explicitSettings.set(row.module_id, Boolean(row.enabled));
    }

    return moduleIds.map((modId) => {
      if (org.profile === 'regulated' && ['nuke', 'deniability', 'onion'].includes(modId)) {
        return { module_id: modId, enabled: false };
      }
      const isExplicit = explicitSettings.has(modId);
      return {
        module_id: modId,
        enabled: isExplicit ? explicitSettings.get(modId) : true
      };
    });
  }

  /**
   * Update module enabled status for an organization
   */
  static async setOrgModule(orgId, moduleId, enabled, actor) {
    const ModuleLoader = require('./ModuleLoader');
    return ModuleLoader.setOrgModuleStatus(orgId, moduleId, enabled, actor);
  }
}

module.exports = OrgService;
