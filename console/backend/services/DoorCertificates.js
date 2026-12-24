/**
 * The certificate of a door (ADR 0066). A browser opens a page without a warning only with a certificate of a public
 * authority. This server orders one for all the names of the network, `*.<ending>`, and never has its key: the door makes
 * it, and says its public half with a signature (DoorRequest.js).
 *
 * The person makes two records in their own domain, once. The CNAME sends the authority to a text record elsewhere, which is
 * the only thing this server can write. The CAA lets this one account order, and only with that proof.
 */
const crypto = require('crypto');
const dns = require('dns').promises;
const { getPgPool, isPostgres } = require('../db/index');
const { effectiveSearchDomain, isPublicEnding } = require('../utils/meshNames');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const { getDistributedLeaderService } = require('./DistributedLeaderService');
const { CAPABILITY } = require('./DoorPages');
const { Acme } = require('./Acme');
const DeSec = require('./DeSec');
const DoorRequest = require('./DoorRequest');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');

const DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';
const DEFAULT_ORG = 'org-default';
/** After a certificate, the next is ordered no sooner: an authority gives five a week for one name. */
const REST_HOURS = 36;
/** The longest pause between two tries that failed. The first is five minutes. */
const LONGEST_PAUSE_MINUTES = 12 * 60;
/** How long the text record may take to be seen everywhere. */
const PROOF_PATIENCE_MS = 150_000;
/** Problems that only the person can end. */
const theirs = ['no_cname', 'no_caa', 'open_caa', 'other_caa', 'private_ending'];

let pace = { proof: 5000, authority: { tries: 60, every: 2000 } };

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const trouble = (code, message) => Object.assign(new Error(message), { code });
const directoryUrl = () => process.env.SOVEREIGN_ACME_DIRECTORY || DIRECTORY;
const bare = (name) => String(name).toLowerCase().replace(/\.$/, '');

const READ = `SELECT c.*, o.door_node_id, o.search_domain, o.slug AS org_slug, n.node_capabilities
    FROM door_certificates c JOIN organizations o ON o.id = c.organization_id
    LEFT JOIN nodes n ON n.id = o.door_node_id AND NOT n.is_quarantined AND n.admission_hold IS NULL
     AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = o.id`;

async function readRow(organizationId) {
  const { rows } = await getPgPool().query(`${READ} WHERE c.organization_id = $1`, [organizationId]);
  return rows[0];
}

const endingOf = (row) => effectiveSearchDomain(row.search_domain, row.org_slug);
const nameOf = (row) => `*.${endingOf(row)}`;

/** The two records, as the person has to make them. */
function recordsOf(row) {
  const ending = endingOf(row);
  return [
    { type: 'CNAME', name: `${DeSec.PROOF}.${ending}`, value: `${DeSec.PROOF}.${row.proof_domain}` },
    {
      type: 'CAA',
      name: ending,
      flags: 0,
      tag: 'issue',
      value: `${row.authority}; validationmethods=dns-01; accounturi=${row.account_url}`
    }
  ];
}

/**
 * Asks the servers that hold a name themselves: the one of this machine may remember for an hour that a record made just
 * now is not there. If those cannot be asked, it is asked after all.
 */
async function resolverFor(name) {
  const own = new dns.Resolver({ timeout: 5000, tries: 2 });
  if (process.env.SOVEREIGN_DOOR_DNS) {
    own.setServers([process.env.SOVEREIGN_DOOR_DNS]);
    return own;
  }
  const labels = name.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    try {
      const servers = await own.resolveNs(labels.slice(i).join('.'));
      const found = await Promise.allSettled(servers.slice(0, 3).map((server) => own.resolve4(server)));
      const addresses = found.flatMap((f) => (f.status === 'fulfilled' ? f.value : []));
      if (addresses.length === 0) return own;
      const direct = new dns.Resolver({ timeout: 5000, tries: 2 });
      direct.setServers(addresses);
      // One that does not answer on this network is as good as none.
      await direct.resolveSoa(labels.slice(i).join('.'));
      return direct;
    } catch {
      // No servers of its own at this level.
    }
  }
  return own;
}

const NOTHING = ['ENODATA', 'ENOTFOUND'];
async function look(name, how) {
  try {
    return await (await resolverFor(name))[how](name);
  } catch (err) {
    if (NOTHING.includes(err.code)) return [];
    throw trouble('dns_silent', `the name servers of ${name} did not answer: ${err.code}`);
  }
}

/** One CAA value as the authority reads it: who, and under which conditions (RFC 8659, 8657). */
function readCaa(value) {
  const [who, ...rest] = String(value)
    .split(';')
    .map((part) => part.trim());
  const conditions = Object.fromEntries(
    rest.filter(Boolean).map((part) => {
      const at = part.indexOf('=');
      return [part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim()];
    })
  );
  return { who: who.toLowerCase(), conditions };
}

/**
 * The records of the person: what is wrong with them, or null, and the CAA records beside ours that let somebody else order
 * as well (`other_caa`). Some providers add those by themselves (Cloudflare does), so an administrator can accept them. One
 * that comes later does not stop a renewal, which would protect nothing, but it is shown and written down.
 */
async function lookAtRecords(row) {
  if (!isPublicEnding(endingOf(row))) return { problem: 'private_ending', others: [] };
  const [cname, caa] = recordsOf(row);
  const targets = await look(cname.name, 'resolveCname');
  if (!targets.some((t) => bare(t) === cname.value)) return { problem: 'no_cname', others: row.other_records };
  const found = (await look(caa.name, 'resolveCaa')).flatMap((r) =>
    ['issue', 'issuewild']
      .filter((tag) => r[tag] !== undefined)
      .map((tag) => ({ tag, value: r[tag], ...readCaa(r[tag]) }))
  );
  const isOurs = (r) => r.who === row.authority && r.conditions.accounturi === row.account_url;
  const others = [...new Set(found.filter((r) => r.who !== '' && !isOurs(r)).map((r) => `${r.tag} ${r.value}`))]
    .map((r) => r.slice(0, 300))
    .sort();
  // As `issuewild` alone it would leave the single names open to every authority (RFC 8659).
  if (!found.some((r) => r.tag === 'issue' && isOurs(r))) return { problem: 'no_caa', others };
  if (!found.filter(isOurs).every((r) => r.conditions.validationmethods === 'dns-01')) {
    return { problem: 'open_caa', others };
  }
  return { problem: others.length > 0 && !row.accepted_records ? 'other_caa' : null, others };
}

/** Keeps which records let others order, and writes down one that an administrator has not accepted. */
async function noteOthers(row, others) {
  if (JSON.stringify(others) === JSON.stringify(row.other_records)) return;
  await getPgPool().query('UPDATE door_certificates SET other_records = $2 WHERE organization_id = $1', [
    row.organization_id,
    others
  ]);
  const added = others.filter((r) => !row.other_records.includes(r) && !(row.accepted_records || []).includes(r));
  if (added.length === 0) return;
  await logAuditEvent({
    eventType: 'DOOR_CERTIFICATE_OTHERS_SEEN',
    organizationId: row.organization_id,
    severity: 'warn',
    targetId: row.organization_id,
    targetType: 'organization',
    message: 'Records in the DNS let others order certificates for the names of the network',
    metadata: { records: added }
  });
}

/** Whether the door needs another certificate than the newest there is. */
function needsOne(row, now = Date.now()) {
  // What the device before this one asked with is not ordered: it may have been taken away because nobody trusts it.
  if (!row.request_key || row.request_node !== row.door_node_id) return false;
  if (!row.chain || row.name !== nameOf(row)) return true;
  // A third of its time is left.
  const from = row.not_before.getTime();
  if (now > from + ((row.not_after.getTime() - from) * 2) / 3) return true;
  // A door that lost its key: it uses another certificate, and asks with another key.
  return row.request_key !== row.chain_key && row.in_use !== row.fingerprint;
}

/** Whether the newest certificate is for a key of the device that has the door now, as far as it said. */
const holds = (row) =>
  !row.request_key ||
  (row.request_node === row.door_node_id && (row.request_key === row.chain_key || row.in_use === row.fingerprint));

const isServed = (row) => Boolean(row.door_node_id) && (row.node_capabilities || []).includes(CAPABILITY);

/** What the authority sent, if it is what was asked for: the key of the door, one name, and good now. */
function readChain(text, row) {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g) || [];
  if (blocks.length < 1 || blocks.length > 6 || text.length > 60_000) {
    throw trouble('authority_answer', 'the authority sent no certificate');
  }
  const leaf = new crypto.X509Certificate(blocks[0]);
  const key = leaf.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  if (key !== row.request_key || leaf.subjectAltName !== `DNS:${nameOf(row)}`) {
    throw trouble('authority_answer', 'the authority sent a certificate for something else');
  }
  const [from, until] = [new Date(leaf.validFrom), new Date(leaf.validTo)];
  if (!(until > new Date())) throw trouble('authority_answer', 'the authority sent a certificate that is over');
  return {
    chain: `${blocks.join('\n')}\n`,
    fingerprint: crypto.createHash('sha256').update(leaf.raw).digest('hex'),
    from,
    until
  };
}

/** Waits until the servers of the text record say it. After that the authority is asked in any case, and says why not. */
async function untilSeen(domain, text) {
  const name = `${DeSec.PROOF}.${domain}`;
  for (const end = Date.now() + PROOF_PATIENCE_MS; Date.now() < end; ) {
    const said = await look(name, 'resolveTxt').catch(() => []);
    if (said.some((parts) => parts.join('') === text)) return;
    await new Promise((resolve) => setTimeout(resolve, pace.proof));
  }
}

async function order(row) {
  const { problem, others } = await lookAtRecords(row);
  await noteOthers(row, others);
  if (problem) throw trouble(problem, 'a record of the person is not as it should be');
  const request = DoorRequest.write(nameOf(row), row.request_key, row.request_signature);
  // The ending changed since: the door signs again for the new one.
  if (!request) throw trouble('door_waits', 'the door has not asked for this name yet');
  const org = row.organization_id;
  const token = await CryptoShreddingService.openForOrg(org, row.proof_token);
  const acme = new Acme({
    directory: row.directory,
    key: await CryptoShreddingService.openForOrg(org, row.account_key),
    url: row.account_url
  });
  const text = await acme.order(nameOf(row), request, {
    prove: async (proof) => {
      await DeSec.write(row.proof_domain, token, [proof]);
      await untilSeen(row.proof_domain, proof);
      return () =>
        DeSec.write(row.proof_domain, token, []).catch((err) =>
          logger.warn(`[DOOR] the proof of ${org} was not removed: ${err.message}`)
        );
    },
    // The door may be another device by now.
    confirm: async () => {
      const now = await readRow(org);
      if (!now || !isServed(now) || !needsOne(now) || now.request_key !== row.request_key) {
        throw trouble('door_waits', 'the door changed meanwhile');
      }
    },
    pace: pace.authority
  });
  return readChain(text, row);
}

/** One organisation's turn. The next try is set before anything outside is asked, so a crash does not ask in a circle. */
async function attempt(row) {
  const pool = getPgPool();
  const org = row.organization_id;
  const pause = Math.min(5 * 2 ** Math.min(row.attempts, 12), LONGEST_PAUSE_MINUTES);
  const claimed = await pool.query(
    `UPDATE door_certificates SET attempts = attempts + 1, next_try_at = NOW() + $2::int * INTERVAL '1 minute'
      WHERE organization_id = $1 AND next_try_at <= NOW()`,
    [org, pause]
  );
  // Another server has begun with it.
  if (claimed.rowCount === 0) return false;
  try {
    const made = await order(row);
    // Only if nobody turned it off, or on again, meanwhile.
    const { rowCount } = await pool.query(
      `UPDATE door_certificates SET name = $2, chain = $3, chain_key = $4, fingerprint = $5, not_before = $6, not_after = $7,
              problem = NULL, detail = NULL, failing_since = NULL, attempts = 0,
              next_try_at = NOW() + INTERVAL '${REST_HOURS} hours'
        WHERE organization_id = $1 AND account_url = $8 AND request_key = $4`,
      [org, nameOf(row), made.chain, row.request_key, made.fingerprint, made.from, made.until, row.account_url]
    );
    if (rowCount === 0) return false;
    logger.info(`[DOOR] ${org} has a certificate until ${made.until.toISOString()}`);
    await require('./AclEngine').bumpNetmap();
    return true;
  } catch (err) {
    const code = /^[a-z_]{1,32}$/.test(err.code) ? err.code : 'other';
    logger.warn(`[DOOR] no certificate for ${org}: ${err.message}`);
    // What waits for the person or for the door is no failure, and is looked at again soon.
    const waits = theirs.includes(code) || code === 'door_waits';
    await pool.query(
      `UPDATE door_certificates SET problem = $2, detail = $3::text,
              failing_since = CASE WHEN $4 AND chain IS NULL THEN NULL ELSE COALESCE(failing_since, NOW()) END,
              attempts = CASE WHEN $4 THEN 0 ELSE attempts END
        WHERE organization_id = $1`,
      [org, code, err.detail || null, waits]
    );
    return false;
  }
}

/** Orders what is due, one after the other. */
async function sweep() {
  const { rows } = await getPgPool().query(`${READ} WHERE c.next_try_at <= NOW() ORDER BY c.next_try_at`);
  let made = 0;
  for (const { organization_id: org } of rows.filter((row) => isServed(row) && needsOne(row))) {
    // As it is now: the one before may have taken minutes.
    const row = await readRow(org);
    if (row && isServed(row) && needsOne(row) && (await attempt(row))) made++;
  }
  return made;
}

/**
 * What the door asks with. Believed only from the device that has the door, and only if the key signed the request for the
 * name its network has now.
 */
async function record(nodeId, said) {
  const { rows } = await getPgPool().query(`${READ} WHERE o.door_node_id = $1 AND n.id = $1`, [nodeId]);
  const [row] = rows;
  if (!row || !isServed(row)) return false;
  const same =
    row.request_node === nodeId && row.request_key === said.public_key && row.request_signature === said.signature;
  if (same && (row.in_use || '') === (said.in_use || '')) return false;
  if (!DoorRequest.write(nameOf(row), said.public_key, said.signature)) {
    logger.warn(`[DOOR] ${nodeId} asked for a certificate with a request that is none`);
    return false;
  }
  await getPgPool().query(
    // The names have another ending, or another device has the door: that is another certificate, and does not wait for the
    // rest after the last.
    `UPDATE door_certificates SET request_key = $2, request_signature = $3, in_use = NULLIF($4, ''), request_node = $6::text,
            next_try_at = CASE WHEN attempts = 0 AND (name <> $5::text OR request_node <> $6::text) THEN NOW() ELSE next_try_at END
      WHERE organization_id = $1`,
    [row.organization_id, said.public_key, said.signature, said.in_use || '', nameOf(row), nodeId]
  );
  return true;
}

/** For the network map of the device with the door. */
async function forNode(node) {
  if (!isPostgres() || node.is_quarantined || !(node.node_capabilities || []).includes(CAPABILITY)) return null;
  const { rows } = await getPgPool().query(`${READ} WHERE o.door_node_id = $1`, [node.id]);
  const [row] = rows;
  if (!row || !isServed(row) || !isPublicEnding(endingOf(row))) return null;
  return { name: nameOf(row), ...(row.chain && row.name === nameOf(row) ? { chain: row.chain } : {}) };
}

/** How it stands, for an administrator. */
async function overview(organizationId) {
  const { rows } = await getPgPool().query(`${READ} WHERE c.organization_id = $1`, [organizationId]);
  const [row] = rows;
  if (!row) return { on: false, authority: new URL(directoryUrl()).hostname };
  const current = Boolean(row.chain) && row.name === nameOf(row);
  return {
    on: true,
    authority: row.authority,
    name: nameOf(row),
    records: recordsOf(row),
    until: current ? row.not_after : null,
    in_use: current && row.in_use === row.fingerprint && row.request_node === row.door_node_id,
    // The door has the key of another one: it lost its own, or got the door after this one was made.
    other_key: current && !holds(row),
    others: row.other_records,
    accepted: row.accepted_records,
    door_asked: Boolean(row.request_key) && row.request_node === row.door_node_id,
    problem: row.problem,
    detail: row.detail,
    failing_since: row.failing_since,
    next_try_at: row.next_try_at
  };
}

/** The terms of the authority, which the person agrees to before anything is made there. */
async function terms() {
  const acme = new Acme({ directory: directoryUrl(), key: Acme.newKey() });
  const url = (await acme.links()).meta?.termsOfService;
  return {
    authority: await acme.identity(),
    terms: typeof url === 'string' && url.startsWith('https://') ? url : null
  };
}

/**
 * Turns it on: an account at the authority, and at deSEC the place for the proof. Nothing is ordered before the records of
 * the person are there. `strong` is ended here; the answer says whether that worked.
 */
async function start(organizationId, { token: strong, agreed }) {
  if (agreed !== true) throw refuse(400, 'terms', 'the terms of the authority have to be agreed to');
  if (!DeSec.looksLikeToken(strong)) throw refuse(400, 'desec_token', 'this is no token of deSEC');
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT o.search_domain, o.slug AS org_slug, o.door_node_id, c.organization_id AS already
       FROM organizations o LEFT JOIN door_certificates c ON c.organization_id = o.id WHERE o.id = $1`,
    [organizationId]
  );
  if (rows[0]?.already) throw refuse(409, 'already_on', 'certificates are got already');
  if (!rows[0]?.door_node_id) throw refuse(409, 'no_door', 'no device opens pages over https yet');
  if (!isPublicEnding(endingOf(rows[0]))) {
    throw refuse(409, 'private_ending', 'browsers trust only names under a public domain');
  }
  const key = Acme.newKey();
  const acme = new Acme({ directory: directoryUrl(), key });
  let account;
  let authority;
  let place;
  try {
    authority = await acme.identity();
    account = await acme.register();
    place = await DeSec.prepare(strong);
  } catch (err) {
    if (!err.code) throw err;
    throw refuse(502, err.code, err.message);
  }
  const { rowCount } = await pool.query(
    `INSERT INTO door_certificates (organization_id, directory, account_url, account_key, authority, proof_domain, proof_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (organization_id) DO NOTHING`,
    [
      organizationId,
      acme.directory,
      account,
      await CryptoShreddingService.sealForOrg(organizationId, key),
      authority,
      place.domain,
      await CryptoShreddingService.sealForOrg(organizationId, place.token)
    ]
  );
  const forgotten = await DeSec.forget(strong);
  if (rowCount === 0) throw refuse(409, 'already_on', 'certificates are got already');
  await require('./AclEngine').bumpNetmap();
  return { forgotten };
}

/**
 * Looks at the records now, and lets the next sweep order at once. `accept` are the records beside ours that an
 * administrator saw and accepts; the answer has `accepted` only if there is none they did not see.
 */
async function check(organizationId, { accept = null } = {}) {
  const pool = getPgPool();
  const row = await readRow(organizationId);
  if (!row) throw refuse(404, 'not_on', 'nobody gets certificates here');
  let problem;
  let accepted = null;
  try {
    let seen = await lookAtRecords(row);
    if (accept && seen.others.length > 0 && seen.others.every((r) => accept.includes(r))) {
      accepted = seen.others;
      await pool.query('UPDATE door_certificates SET accepted_records = $2 WHERE organization_id = $1', [
        organizationId,
        accepted
      ]);
      seen = { ...seen, problem: seen.problem === 'other_caa' ? null : seen.problem };
      row.accepted_records = accepted;
    }
    await noteOthers(row, seen.others);
    problem = seen.problem;
  } catch (err) {
    if (err.code !== 'dns_silent') throw err;
    problem = err.code;
  }
  // The pause after a refusal of the authority stays, and so does the rest after a certificate: who asks too often is not
  // answered for a week.
  await pool.query(
    `UPDATE door_certificates SET problem = $2::text, detail = NULL, next_try_at = CASE WHEN attempts > 0 OR name = $3::text THEN next_try_at ELSE NOW() END
      WHERE organization_id = $1 AND (attempts = 0 OR $2::text IS NOT NULL)`,
    [organizationId, problem, nameOf(row)]
  );
  return { problem, accepted };
}

/** Turns it off, and says which records are left in the domain of the person. The door goes on with what it has. */
async function stop(organizationId) {
  const pool = getPgPool();
  const { rows } = await pool.query(`${READ} WHERE c.organization_id = $1`, [organizationId]);
  if (rows.length === 0) throw refuse(404, 'not_on', 'nobody gets certificates here');
  await pool.query('DELETE FROM door_certificates WHERE organization_id = $1', [organizationId]);
  await require('./AclEngine').bumpNetmap();
  // The token is good for one record only, but nobody needs it any more.
  const ended = await CryptoShreddingService.openForOrg(organizationId, rows[0].proof_token)
    .then((token) => DeSec.forget(token))
    .catch(() => false);
  return { records: recordsOf(rows[0]), proof_domain: rows[0].proof_domain, token_forgotten: ended };
}

let timer = null;
function startSweeper(intervalMs = 15_000) {
  if (timer || !isPostgres()) return;
  timer = setInterval(() => {
    getDistributedLeaderService()
      .executeAsLeader('door-certificates', sweep)
      .catch(() => {}); // said in the log there
  }, intervalMs);
  timer.unref();
}

module.exports = {
  overview,
  terms,
  start,
  check,
  stop,
  record,
  forNode,
  needsOne,
  readCaa,
  sweep,
  startSweeper,
  /** For tests: how long to wait between two looks. */
  setPace: (value) => {
    pace = value;
  }
};
