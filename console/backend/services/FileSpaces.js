/**
 * File spaces on request (ADR 0071). A person asks, somebody who may says yes, and the program beside the file server
 * (the provider) fetches the order and makes the space.
 *
 * NeroNet decides who. The file server decides what is possible: it holds the ceilings, refuses names, gives one first
 * password for an empty space and never another. So nothing an answer says is trusted for more than its own space, and
 * nothing in it is shown as an address.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const { publishAnswer, listenForAnswers } = require('../db/valkey');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const ServiceAccess = require('./ServiceAccess');
const { refuseWithSpaces } = require('./AccessGroups');
const StorageAlerts = require('./StorageAlerts');
const { EVERYTHING } = require('./HiddenGroups');
const { isMember } = require('./DevicePersonService');

const DEFAULT_ORG = 'org-default';
const MAX_PROVIDERS = 20;
const MAX_WAITING = 3;
const MAX_ASKED_A_DAY = 10;
const DAY = 24 * 60 * 60;
/** How long an order may wait for the file server. A password is for whoever has just confirmed who they are. */
const SECONDS = { make: DAY, limit: DAY, close: DAY, first_password: 45 };
/** What takes room: a closed space keeps its files, and its name. */
const TAKES_ROOM = ['waiting', 'making', 'open', 'closing', 'closed'];
/** After these the same button may be tried again. After any other, only the owner of the file server helps. */
const TRY_AGAIN = ['busy', 'failed', 'not_ready', 'no_answer'];
/** Asked again, the file server would refuse a closing for these again: the space is not one that NeroNet made there. */
const NEVER_CLOSED = ['not_ours', 'no_such_space'];
/** A space `s` whose closing ended so. It may still be open on the file server, and only its owner can close it there. */
const STUCK = `(s.status = 'closing' AND COALESCE((SELECT o.kind = 'close' AND o.status = 'refused'
      AND o.refusal IN (${NEVER_CLOSED.map((code) => `'${code}'`).join(', ')})
    FROM space_orders o WHERE o.space_id = s.id ORDER BY o.created_at DESC, o.id LIMIT 1), FALSE))`;
/** As nerosmb-spaces makes them: nothing else is passed on as a password. */
const PASSWORD = /^[a-hjkmnp-z2-9]{4}(-[a-hjkmnp-z2-9]{4}){4}$/;
const CODE = /^[a-z_]{1,32}$/;

const newId = (prefix) => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

async function transaction(work) {
  return retryDeadlock(async () => {
    const client = await getPgPool().connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

/** Changes of the requests at one provider wait for each other: the row of the provider is the lock. */
async function lockProvider(client, organizationId, providerId) {
  const { rows } = await client.query(
    'SELECT * FROM space_providers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [providerId, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_provider', 'no such file server');
  return rows[0];
}

async function lockSpace(client, organizationId, spaceId) {
  const { rows } = await client.query(
    `SELECT s.*, p.name AS provider_name, p.max_gib, ${STUCK} AS stuck,
            COALESCE((SELECT username FROM users WHERE id = s.user_id), s.person_name) AS username
       FROM spaces s JOIN space_providers p ON p.id = s.provider_id
      WHERE s.id = $1 AND p.organization_id = $2 FOR UPDATE OF s`,
    [spaceId, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_space', 'no such space');
  return rows[0];
}

async function order(client, spaceId, kind, { sizeGib = null, actorId = null } = {}) {
  const { rows } = await client.query(
    `INSERT INTO space_orders (id, space_id, kind, size_gib, asked_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + $6 * INTERVAL '1 second') RETURNING *`,
    [newId('spo'), spaceId, kind, sizeGib, actorId, SECONDS[kind]]
  );
  return rows[0];
}

// --- The file servers ------------------------------------------------------------------------

const newToken = () => `nfs_${crypto.randomBytes(32).toString('base64url')}`;

/** The token is in the answer and nowhere else. */
async function addProvider(organizationId, fields, { actorId, sight }) {
  const token = newToken();
  const provider = await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('space-providers'), hashtext($1))", [organizationId]);
    const count = await client.query('SELECT COUNT(*)::int AS n FROM space_providers WHERE organization_id = $1', [
      organizationId
    ]);
    if (count.rows[0].n >= MAX_PROVIDERS) {
      throw refuse(409, 'too_many_providers', `at most ${MAX_PROVIDERS} file servers`);
    }
    if (fields.service_id) await ServiceAccess.requireService(client, organizationId, fields.service_id, sight);
    const { rows } = await client.query(
      `INSERT INTO space_providers (id, organization_id, name, host, max_gib, everyone_may_ask, service_id, token_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        newId('spp'),
        organizationId,
        fields.name,
        fields.host,
        fields.max_gib,
        fields.everyone_may_ask,
        fields.service_id,
        hashOf(token),
        actorId
      ]
    );
    if (fields.service_id) await refuseWithSpaces(client, fields.service_id);
    return rows[0];
  });
  return { provider, token };
}

async function changeProvider(organizationId, providerId, fields, { sight }) {
  const changed = await transaction(async (client) => {
    const before = await lockProvider(client, organizationId, providerId);
    const next = { ...before, ...fields };
    if (fields.service_id) await ServiceAccess.requireService(client, organizationId, fields.service_id, sight);
    const { rows } = await client.query(
      `UPDATE space_providers SET name = $2, host = $3, max_gib = $4, everyone_may_ask = $5, service_id = $6
        WHERE id = $1 RETURNING *`,
      [providerId, next.name, next.host, next.max_gib, next.everyone_may_ask, next.service_id]
    );
    if (fields.service_id) await refuseWithSpaces(client, fields.service_id);
    return { before, after: rows[0] };
  });
  if (fields.service_id !== undefined) await settleAccess().catch(warnOfAccess);
  return changed;
}

/** The old token ends with it. */
async function replaceToken(organizationId, providerId) {
  const token = newToken();
  const provider = await transaction(async (client) => {
    const found = await lockProvider(client, organizationId, providerId);
    await client.query('UPDATE space_providers SET token_hash = $2, token_made_at = NOW() WHERE id = $1', [
      providerId,
      hashOf(token)
    ]);
    await StorageAlerts.forgetLink(client, providerId);
    return found;
  });
  return { provider, token };
}

/** NeroNet forgets it. Its spaces stay as they are on the file server; the access they gave ends. */
async function removeProvider(organizationId, providerId) {
  const removed = await transaction(async (client) => {
    const provider = await lockProvider(client, organizationId, providerId);
    await client.query('DELETE FROM space_providers WHERE id = $1', [providerId]);
    return provider;
  });
  await settleAccess().catch(warnOfAccess);
  return removed;
}

/** What somebody may do at a file server; null takes it away. */
async function setRight(organizationId, providerId, userId, right) {
  return transaction(async (client) => {
    const provider = await lockProvider(client, organizationId, providerId);
    if (!right) {
      const { rowCount } = await client.query('DELETE FROM space_rights WHERE provider_id = $1 AND user_id = $2', [
        providerId,
        userId
      ]);
      if (!rowCount) throw refuse(404, 'no_such_right', 'this person has no right of their own here');
      return provider;
    }
    if (!(await isMember(organizationId, userId, client))) {
      throw refuse(404, 'no_such_person', 'no such person in the organisation');
    }
    await client.query(
      `INSERT INTO space_rights (provider_id, user_id, free_spaces, free_gib) VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider_id, user_id) DO UPDATE SET free_spaces = EXCLUDED.free_spaces, free_gib = EXCLUDED.free_gib`,
      [providerId, userId, right.free_spaces, right.free_gib]
    );
    return provider;
  });
}

// --- Asking and answering --------------------------------------------------------------------

const nameTaken = (err) => {
  if (err.code === '23505' && err.constraint === 'idx_spaces_name') {
    throw refuse(409, 'name_taken', 'this name is taken');
  }
  throw err;
};

/** Whether this person gets the space without a yes: an administrator, or somebody within what they were given. */
async function isFree(client, right, { providerId, userId, sizeGib }) {
  if (!right || right.free_spaces === 0) return false;
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(size_gib), 0)::bigint AS gib FROM spaces
      WHERE provider_id = $1 AND user_id = $2 AND status = ANY($3)`,
    [providerId, userId, TAKES_ROOM.filter((s) => s !== 'waiting')]
  );
  return rows[0].n < right.free_spaces && Number(rows[0].gib) + sizeGib <= right.free_gib;
}

async function ask(organizationId, providerId, { userId, isAdministrator, name, sizeGib, reason }) {
  return transaction(async (client) => {
    const provider = await lockProvider(client, organizationId, providerId);
    if (!provider.gives_spaces) throw refuse(404, 'no_such_provider', 'no such file server');
    const { rows: rights } = await client.query('SELECT * FROM space_rights WHERE provider_id = $1 AND user_id = $2', [
      providerId,
      userId
    ]);
    // Told like a file server that is not there: its name is for those who may ask.
    if (!isAdministrator && !rights[0] && !provider.everyone_may_ask) {
      throw refuse(404, 'no_such_provider', 'no such file server');
    }
    if (sizeGib > provider.max_gib) throw refuse(400, 'too_large', `at most ${provider.max_gib} GB`);
    const free = isAdministrator || (await isFree(client, rights[0], { providerId, userId, sizeGib }));
    await client.query("SELECT pg_advisory_xact_lock(hashtext('space-requests'), hashtext($1))", [userId]);
    const { rows: asked } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'waiting')::int AS waiting,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 day')::int AS today FROM spaces WHERE user_id = $1`,
      [userId]
    );
    if (!isAdministrator && (asked[0].today >= MAX_ASKED_A_DAY || (!free && asked[0].waiting >= MAX_WAITING))) {
      throw refuse(429, 'too_many_requests', 'too many requests; wait for an answer, or until tomorrow');
    }
    const { rows } = await client
      .query(
        `INSERT INTO spaces (id, provider_id, user_id, name, size_gib, reason, status, decided_by, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::boolean THEN NOW() END) RETURNING *`,
        [
          newId('spc'),
          providerId,
          userId,
          name,
          sizeGib,
          reason,
          free ? 'making' : 'waiting',
          isAdministrator ? userId : null,
          free
        ]
      )
      .catch(nameTaken);
    if (free) await order(client, rows[0].id, 'make', { sizeGib, actorId: userId });
    return { provider, space: rows[0] };
  });
}

/**
 * Takes a request back, or puts away one that came to nothing. An administrator can do the second for others, and puts away a
 * space that the file server no longer has, or that its owner has to close there. Its name and size are free again.
 */
async function takeBack(organizationId, spaceId, { userId, isAdministrator }) {
  return transaction(async (client) => {
    const space = await lockSpace(client, organizationId, spaceId);
    const ended = isAdministrator && (space.stuck || (space.status === 'closed' && space.missing_at !== null));
    const over = space.status === 'failed' || space.status === 'denied' || ended;
    if (space.user_id !== userId && !(isAdministrator && over)) throw refuse(404, 'no_such_space', 'no such space');
    if (space.status !== 'waiting' && !over) throw refuse(409, 'already_answered', 'this request was answered already');
    await client.query("UPDATE spaces SET status = 'withdrawn', person_name = NULL WHERE id = $1", [spaceId]);
    return { ...space, leftThere: ended };
  });
}

async function decide(organizationId, spaceId, { approve, sizeGib }, actorId) {
  return transaction(async (client) => {
    const space = await lockSpace(client, organizationId, spaceId);
    if (space.status !== 'waiting') throw refuse(409, 'already_answered', 'this request was answered already');
    const size = sizeGib ?? space.size_gib;
    if (approve) {
      if (size > space.max_gib) throw refuse(400, 'too_large', `at most ${space.max_gib} GB`);
      if (!space.user_id || !(await isMember(organizationId, space.user_id, client))) {
        throw refuse(409, 'person_gone', 'this person is not in the organisation any more');
      }
    }
    await client.query(
      'UPDATE spaces SET status = $2, size_gib = $3, decided_by = $4, decided_at = NOW() WHERE id = $1',
      [spaceId, approve ? 'making' : 'denied', size, actorId]
    );
    if (approve) await order(client, spaceId, 'make', { sizeGib: size, actorId });
    return { ...space, size_gib: size };
  });
}

async function resize(organizationId, spaceId, sizeGib, actorId) {
  return transaction(async (client) => {
    const space = await lockSpace(client, organizationId, spaceId);
    if (space.status !== 'open') throw refuse(409, 'not_open', 'this space is not open');
    if (sizeGib > space.max_gib) throw refuse(400, 'too_large', `at most ${space.max_gib} GB`);
    await client.query(
      "UPDATE space_orders SET status = 'expired' WHERE space_id = $1 AND kind = 'limit' AND status = 'waiting'",
      [spaceId]
    );
    // What the space holds is changed by the answer, not by the wish.
    await order(client, spaceId, 'limit', { sizeGib, actorId });
    return space;
  });
}

/** The files stay on the file server, and only its owner opens the space again. */
async function close(organizationId, spaceId, { actorId, userId }) {
  return transaction(async (client) => {
    const space = await lockSpace(client, organizationId, spaceId);
    if (userId && space.user_id !== userId) throw refuse(404, 'no_such_space', 'no such space');
    if (space.status !== 'open') throw refuse(409, 'not_open', 'this space is not open');
    await orderClosing(client, spaceId, actorId);
    return space;
  });
}

/** Closes the spaces of somebody who is blocked or removed, in the caller's transaction. Returns their names. */
async function closeOf(client, organizationId, userId, actorId) {
  const { rows } = await client.query(
    `SELECT s.id, s.name, s.status FROM spaces s JOIN space_providers p ON p.id = s.provider_id
      WHERE s.user_id = $1 AND p.organization_id = $2 AND s.status IN ('waiting', 'open') ORDER BY s.id FOR UPDATE OF s`,
    [userId, organizationId]
  );
  const open = rows.filter((s) => s.status === 'open');
  for (const { id } of open) await orderClosing(client, id, actorId);
  await client.query("UPDATE spaces SET status = 'withdrawn' WHERE id = ANY($1) AND status = 'waiting'", [
    rows.map((s) => s.id)
  ]);
  return open.map((s) => s.name);
}

async function orderClosing(client, spaceId, actorId = null) {
  await client.query("UPDATE spaces SET status = 'closing', password_asked_at = NULL WHERE id = $1", [spaceId]);
  await client.query("UPDATE space_orders SET status = 'expired' WHERE space_id = $1 AND status = 'waiting'", [
    spaceId
  ]);
  await order(client, spaceId, 'close', { actorId });
}

/**
 * The first password of a space, for its person only and right after they confirmed who they are. It comes from the file
 * server, passes through this process once, and is neither stored nor logged.
 */
async function firstPassword(organizationId, spaceId, userId, { signal } = {}) {
  let answered;
  const answer = new Promise((resolve) => (answered = resolve));
  let orderId = null;
  const early = [];
  const receive = (message) => {
    if (orderId === null) early.push(message);
    else if (message.order === orderId) answered(message);
  };
  const stop = await listenForAnswers(receive);
  let timer;
  try {
    signal?.addEventListener('abort', () => answered(null), { once: true });
    // Nobody waits any more: the only password is not used up for nobody.
    if (signal?.aborted) throw refuse(499, 'password_no_answer', 'nobody waits for the password');
    const { space, wanted } = await transaction(async (client) => {
      const found = await lockSpace(client, organizationId, spaceId);
      if (found.user_id !== userId) throw refuse(404, 'no_such_space', 'no such space');
      if (found.status !== 'open') throw refuse(409, 'not_open', 'this space is not open');
      if (found.password_at) throw refuse(409, 'password_used', 'the first password was already given');
      await client.query('UPDATE spaces SET password_at = NOW() WHERE id = $1', [spaceId]);
      return { space: found, wanted: await order(client, spaceId, 'first_password', { actorId: userId }) };
    });
    orderId = wanted.id;
    early.forEach(receive);
    timer = setTimeout(() => answered(null), SECONDS.first_password * 1000);
    if (signal?.aborted) answered(null);
    const reply = await answer;
    if (reply?.password) return { space, password: reply.password };
    if (!reply) await endOrder(wanted.id);
    const code = reply?.refusal || 'no_answer';
    throw refuse(code === 'no_answer' ? 504 : 409, `password_${code}`, 'the file server gave no password');
  } finally {
    clearTimeout(timer);
    stop();
  }
}

/** A password that nobody waits for any more is not fetched either, and the button may be pressed again. */
const endOrder = (orderId) =>
  getPgPool().query(
    `WITH ended AS (UPDATE space_orders SET status = 'expired' WHERE id = $1 AND status = 'waiting' RETURNING space_id)
     UPDATE spaces SET password_at = NULL FROM ended WHERE spaces.id = ended.space_id`,
    [orderId]
  );

/**
 * Somebody without the password of their space asks for a new one (`wanted`), or has it. The owner of the file server
 * makes it there and hands it over: this only says who waits. An administrator can say that it is done.
 */
async function newPassword(organizationId, spaceId, wanted, { userId, isAdministrator }) {
  return transaction(async (client) => {
    const space = await lockSpace(client, organizationId, spaceId);
    if (space.user_id !== userId && (wanted || !isAdministrator)) throw refuse(404, 'no_such_space', 'no such space');
    if (space.status !== 'open') throw refuse(409, 'not_open', 'this space is not open');
    if (wanted && !space.password_at) throw refuse(409, 'password_ready', 'the first password was not asked for yet');
    if (wanted === Boolean(space.password_asked_at)) return null;
    await client.query('UPDATE spaces SET password_asked_at = CASE WHEN $2::boolean THEN NOW() END WHERE id = $1', [
      spaceId,
      wanted
    ]);
    return space;
  });
}

// --- What each side sees ---------------------------------------------------------------------

const spaceState = (s) => ({
  id: s.id,
  provider_id: s.provider_id,
  name: s.name,
  size_gib: s.size_gib,
  status: s.status,
  failure: s.failure,
  used_bytes: s.used_bytes === null ? null : Number(s.used_bytes),
  created_at: s.created_at,
  ...(s.status === 'open' && s.password_asked_at && { password_asked_at: s.password_asked_at }),
  ...(s.missing_at && { missing: true }),
  ...(s.stuck && { stuck: true })
});

/** For somebody who may ask: the file servers and their own spaces there. */
async function mine(organizationId, userId, isAdministrator) {
  const pool = getPgPool();
  const { rows: spaces } = await pool.query(
    `SELECT s.*, p.host, p.name AS provider_name, ${STUCK} AS stuck FROM spaces s JOIN space_providers p ON p.id = s.provider_id
      WHERE p.organization_id = $1 AND s.user_id = $2 AND s.status <> 'withdrawn' ORDER BY s.created_at, s.id`,
    [organizationId, userId]
  );
  const { rows: providers } = await pool.query(
    `SELECT p.id, p.name, p.max_gib, COALESCE(r.free_spaces, 0) AS free_spaces, COALESCE(r.free_gib, 0) AS free_gib
       FROM space_providers p LEFT JOIN space_rights r ON r.provider_id = p.id AND r.user_id = $2
      WHERE p.organization_id = $1 AND p.gives_spaces AND ($3 OR p.everyone_may_ask OR r.user_id IS NOT NULL) ORDER BY LOWER(p.name), p.id`,
    [organizationId, userId, isAdministrator]
  );
  return {
    providers: providers.map(({ free_spaces, free_gib, ...p }) => ({
      ...p,
      ...(isAdministrator ? { at_once: true } : { free_spaces, free_gib })
    })),
    spaces: spaces.map((s) => ({
      ...spaceState(s),
      provider_name: s.provider_name,
      ...(s.status === 'open' && { host: s.host, password: s.password_at ? 'given' : 'ready' })
    }))
  };
}

/** Everything, for the people who run the network. */
async function list(organizationId, { sight }) {
  const pool = getPgPool();
  const { rows: providers } = await pool.query(
    `SELECT id, kind, name, host, max_gib, everyone_may_ask, service_id, token_made_at, last_seen_at, gives_spaces,
            CASE WHEN unknown_spaces <> '[]' THEN unknown_spaces END AS unknown,
            storage_said_at IS NOT NULL AS storage_alerts
       FROM space_providers WHERE organization_id = $1 ORDER BY LOWER(name), id`,
    [organizationId]
  );
  const ids = providers.map((p) => p.id);
  const { rows: rights } = await pool.query(
    `SELECT r.provider_id, r.user_id, u.username, r.free_spaces, r.free_gib
       FROM space_rights r JOIN users u ON u.id = r.user_id WHERE r.provider_id = ANY($1) ORDER BY LOWER(u.username), u.id`,
    [ids]
  );
  const { rows: spaces } = await pool.query(
    `SELECT s.*, COALESCE(u.username, s.person_name) AS username, ${STUCK} AS stuck, last.kind AS last_kind, last.status AS last_status, last.refusal AS last_refusal
       FROM spaces s LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN LATERAL (SELECT kind, status, refusal FROM space_orders o WHERE o.space_id = s.id
                           ORDER BY o.created_at DESC, o.id LIMIT 1) last ON TRUE
      WHERE s.provider_id = ANY($1) AND s.status <> 'withdrawn' ORDER BY s.status <> 'waiting', s.created_at, s.id`,
    [ids]
  );
  const services = await ServiceAccess.visibleOf(organizationId, sight);
  const at = (rows, id) => rows.filter((r) => r.provider_id === id);
  return providers.map((p) => ({
    ...p,
    unknown: p.unknown ?? undefined,
    // One on a hidden device is not named to whoever does not see it, only that there is one.
    ...(p.service_id && !services.has(p.service_id) && { service_id: null, service_hidden: true }),
    rights: at(rights, p.id).map(({ provider_id, ...r }) => r),
    spaces: at(spaces, p.id).map((s) => ({
      ...spaceState(s),
      number: s.number === null ? null : Number(s.number),
      user_id: s.user_id,
      username: s.username,
      reason: s.reason,
      ...(s.last_kind === 'limit' && s.last_status === 'waiting' && { resizing: true }),
      ...(s.last_refusal && s.status !== 'failed' && { refused: { kind: s.last_kind, why: s.last_refusal } })
    }))
  }));
}

// --- The program beside the file server ------------------------------------------------------

/** The provider with this token, or null. */
async function providerOf(token) {
  if (typeof token !== 'string' || !/^nfs_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const { rows } = await getPgPool().query(
    'UPDATE space_providers SET last_seen_at = NOW() WHERE token_hash = $1 RETURNING id, organization_id, name, token_hash',
    [hashOf(token)]
  );
  return rows[0] || null;
}

/** What the program says of the NeroFS beside it, and whether it gives spaces at all. False for a token that has ended. */
async function storage(provider, { givesSpaces, reports }) {
  return transaction(async (client) => {
    const { rowCount } = await client.query(
      'UPDATE space_providers SET gives_spaces = $3 WHERE id = $1 AND token_hash = $2',
      [provider.id, provider.token_hash, givesSpaces]
    );
    if (rowCount === 0) return false;
    await StorageAlerts.recordLink(client, provider.id, reports);
    return true;
  });
}

/**
 * What waits for this file server: passwords first, because somebody sits in front of the page for them, then the oldest. An
 * order stays here until it is answered or too old.
 */
async function ordersFor(provider) {
  const { rows } = await getPgPool().query(
    `SELECT o.id, o.kind, o.size_gib, s.name, s.number FROM space_orders o JOIN spaces s ON s.id = o.space_id
      WHERE s.provider_id = $1 AND o.status = 'waiting' AND o.expires_at > NOW()
      ORDER BY o.kind <> 'first_password', o.created_at, o.id LIMIT 50`,
    [provider.id]
  );
  return rows.map(({ id, kind, name, size_gib: sizeGib, number }) => ({
    id,
    kind,
    name,
    ...(sizeGib && { size_gib: sizeGib }),
    ...(kind !== 'make' && { number: Number(number) })
  }));
}

/** One order was done or refused. The same answer again changes nothing. */
async function answer(provider, orderId, { done, number, refusal, password }) {
  const result = await transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT o.*, s.name, s.status AS space_status, s.failure, s.user_id FROM space_orders o JOIN spaces s ON s.id = o.space_id
        WHERE o.id = $1 AND s.provider_id = $2 FOR UPDATE`,
      [orderId, provider.id]
    );
    const found = rows[0];
    if (!found) throw refuse(404, 'no_such_order', 'no such order');
    // A space that was made after all, by an answer that came late, is not lost.
    const late = found.kind === 'make' && found.status === 'expired' && found.failure === 'no_answer';
    if (found.status !== 'waiting' && !late) return null;
    if (done && found.kind === 'make' && !number) throw refuse(400, 'invalid_request', 'number is required');
    if (done && found.kind === 'first_password' && !PASSWORD.test(password || '')) {
      throw refuse(400, 'invalid_request', 'password has not the expected form');
    }
    await client.query('UPDATE space_orders SET status = $2, refusal = $3, answered_at = NOW() WHERE id = $1', [
      orderId,
      done ? 'done' : 'refused',
      done ? null : refusal
    ]);
    if (found.kind === 'make') {
      await client
        .query('UPDATE spaces SET status = $2, number = $3, failure = $4 WHERE id = $1', [
          found.space_id,
          done ? 'open' : 'failed',
          done ? number : null,
          done ? null : refusal
        ])
        .catch((err) => {
          if (err.code === '23505') throw refuse(409, 'number_taken', 'another space has this name or number');
          throw err;
        });
    } else if (found.kind === 'limit' && done) {
      await client.query('UPDATE spaces SET size_gib = $2 WHERE id = $1', [found.space_id, found.size_gib]);
    } else if (found.kind === 'close' && done) {
      await client.query("UPDATE spaces SET status = 'closed' WHERE id = $1", [found.space_id]);
    } else if (found.kind === 'first_password' && !done && TRY_AGAIN.includes(refusal)) {
      await client.query('UPDATE spaces SET password_at = NULL WHERE id = $1', [found.space_id]);
    }
    return found;
  });
  if (!result) return;
  if (result.kind === 'first_password') await publishAnswer({ order: orderId, ...(done ? { password } : { refusal }) });
  await logAuditEvent({
    eventType: 'SPACE_ORDER_ANSWERED',
    organizationId: provider.organization_id,
    severity: done ? 'info' : 'warn',
    actorUsername: provider.name,
    targetId: result.space_id,
    targetType: 'space',
    message: `The file server ${provider.name} ${done ? 'did' : 'refused'}: ${result.kind} ${result.name}`,
    metadata: { order_id: orderId, kind: result.kind, number, refusal: done ? undefined : refusal }
  });
  if (result.kind !== 'first_password') await settleAccess().catch(warnOfAccess);
}

/** What the file server says about its spaces: how full they are, and what its owner opened or closed there. */
async function report(provider, spaces) {
  const pool = getPgPool();
  await pool.query(
    `UPDATE spaces s SET used_bytes = r.used_bytes, size_gib = COALESCE(r.size_gib, s.size_gib),
            status = CASE WHEN r.open AND s.status = 'closed' THEN 'open' WHEN NOT r.open THEN 'closed' ELSE s.status END
       FROM jsonb_to_recordset($2::jsonb) AS r(number bigint, name text, open boolean, used_bytes numeric, size_gib int)
      WHERE s.provider_id = $1 AND s.number = r.number AND s.name = r.name AND s.status IN ('open', 'closing', 'closed')`,
    [provider.id, JSON.stringify(spaces)]
  );
  // One that is not in the list was deleted there, or the program lost its record. Nothing is concluded from it here: an
  // administrator reads it and decides.
  await pool.query(
    `UPDATE spaces s SET missing_at = CASE WHEN s.missing_at IS NULL THEN NOW() END
      WHERE s.provider_id = $1 AND s.status IN ('open', 'closing', 'closed')
        AND (s.missing_at IS NULL) <> EXISTS (SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS r(number bigint, name text)
                                               WHERE r.number = s.number AND r.name = s.name)`,
    [provider.id, JSON.stringify(spaces)]
  );
  // The other way round: after a restore of this database there are spaces that nobody here knows. Nobody closes them when
  // their person goes, so an administrator is told. One that is being made is known, its answer is on the way.
  await pool.query(
    `WITH unknown AS (
       SELECT COALESCE(jsonb_agg(jsonb_build_object('number', r.number, 'name', r.name) ORDER BY r.name, r.number), '[]') AS list
         FROM jsonb_to_recordset($2::jsonb) AS r(number bigint, name text, open boolean)
        WHERE r.open AND NOT EXISTS (SELECT 1 FROM spaces s WHERE s.provider_id = $1 AND s.name = r.name
                AND (s.status = 'making' OR (s.number = r.number AND s.status IN ('open', 'closing', 'closed')))))
     UPDATE space_providers p SET unknown_spaces = u.list FROM unknown u WHERE p.id = $1 AND p.unknown_spaces <> u.list`,
    [provider.id, JSON.stringify(spaces)]
  );
}

// --- What happens by itself ------------------------------------------------------------------

const warnOfAccess = (err) => logger.warn(`[SPACES] access to the service of a file server: ${err.message}`);

/** Lets the devices of whoever has an open space reach the file server, and takes that away with their last one. */
async function settleAccess() {
  const lock = await getPgPool().connect();
  try {
    await lock.query('BEGIN');
    // One at a time. Whoever comes in between leaves it to the next look, seconds later.
    const { rows } = await lock.query("SELECT pg_try_advisory_xact_lock(hashtext('space-access')) AS mine");
    if (rows[0].mine) await settleAccessAlone();
  } finally {
    await lock.query('ROLLBACK').catch(() => {});
    lock.release();
  }
}

async function settleAccessAlone() {
  const pool = getPgPool();
  const actor = { actorId: null, sight: EVERYTHING };
  const { rows: over } = await pool.query(
    `SELECT g.id, g.service_id, v.organization_id
       FROM space_grants m JOIN service_grants g ON g.id = m.grant_id JOIN services v ON v.id = g.service_id
      WHERE NOT EXISTS (SELECT 1 FROM spaces s JOIN space_providers p ON p.id = s.provider_id
                         WHERE s.status = 'open' AND s.user_id = g.user_id AND p.service_id = g.service_id)`
  );
  for (const g of over) {
    await ServiceAccess.withdraw(g.organization_id, g.service_id, g.id, actor, { byHand: false }).catch(warnOfAccess);
  }
  const { rows: missing } = await pool.query(
    `SELECT DISTINCT p.service_id, s.user_id, p.organization_id
       FROM spaces s JOIN space_providers p ON p.id = s.provider_id
      WHERE s.status = 'open' AND p.service_id IS NOT NULL AND s.user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM service_grants g WHERE g.service_id = p.service_id
                         AND (g.subject = 'everyone' OR g.user_id = s.user_id))
        AND NOT EXISTS (SELECT 1 FROM space_grants_refused r WHERE r.service_id = p.service_id AND r.user_id = s.user_id)`
  );
  for (const m of missing) {
    try {
      if (!(await isMember(m.organization_id, m.user_id))) continue;
      const wanted = { subject: 'user', id: m.user_id, minutes: null, forSpace: true };
      await ServiceAccess.grant(m.organization_id, m.service_id, wanted, actor);
    } catch (err) {
      warnOfAccess(err);
    }
  }
}

/** Ends what waited too long, closes the spaces of people who left or were suspended, and orders a closing again that did not happen. */
async function lookAfter() {
  if (!isPostgres()) return;
  const left = await transaction(async (client) => {
    const { rows: late } = await client.query(
      `UPDATE space_orders SET status = 'expired' WHERE status = 'waiting' AND expires_at <= NOW() RETURNING space_id, kind`
    );
    const of = (kind) => late.filter((o) => o.kind === kind).map((o) => o.space_id);
    await client.query(
      "UPDATE spaces SET status = 'failed', failure = 'no_answer' WHERE id = ANY($1) AND status = 'making'",
      [of('make')]
    );
    await client.query('UPDATE spaces SET password_at = NULL WHERE id = ANY($1)', [of('first_password')]);

    const gone = `(s.user_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = s.user_id AND u.status = 'active' AND (u.role = 'super-admin'
          OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = p.organization_id)
          OR (p.organization_id = '${DEFAULT_ORG}' AND u.organization_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)))))`;
    await client.query(
      `UPDATE spaces s SET status = 'withdrawn' FROM space_providers p
        WHERE p.id = s.provider_id AND s.status = 'waiting' AND ${gone}`
    );
    const { rows: closing } = await client.query(
      `SELECT s.id, s.name, s.status, p.organization_id FROM spaces s JOIN space_providers p ON p.id = s.provider_id
        WHERE (s.status = 'open' AND ${gone})
           OR (s.status = 'closing' AND NOT ${STUCK} AND NOT EXISTS (SELECT 1 FROM space_orders o WHERE o.space_id = s.id
                 AND (o.status = 'waiting' OR o.created_at > NOW() - INTERVAL '10 minutes')))
        FOR UPDATE OF s SKIP LOCKED`
    );
    for (const { id } of closing) await orderClosing(client, id);
    return closing.filter((s) => s.status === 'open');
  });
  for (const space of left) {
    await logAuditEvent({
      eventType: 'SPACE_CLOSED',
      organizationId: space.organization_id,
      severity: 'warn',
      targetId: space.id,
      targetType: 'space',
      message: `The space ${space.name} is closed, because its person has no active account in the organisation`
    });
  }
  await settleAccess();
}

let timer = null;

function startSweeper(intervalMs = 15000) {
  if (timer) return;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    await lookAfter().catch((err) => logger.warn(`[SPACES] looking after the spaces failed: ${err.message}`));
    running = false;
  }, intervalMs);
  timer.unref();
}

module.exports = {
  CODE,
  STUCK,
  closeOf,
  addProvider,
  changeProvider,
  replaceToken,
  removeProvider,
  setRight,
  ask,
  takeBack,
  decide,
  resize,
  close,
  firstPassword,
  newPassword,
  mine,
  list,
  providerOf,
  storage,
  ordersFor,
  answer,
  report,
  lookAfter,
  startSweeper
};
