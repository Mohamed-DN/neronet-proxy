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
const { BlockList } = require('net');
const { getPgPool, isPostgres } = require('../db/index');
const { effectiveSearchDomain, isPublicEnding } = require('../utils/meshNames');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const { getDistributedLeaderService } = require('./DistributedLeaderService');
const { CAPABILITY } = require('./DoorPages');
const { Acme } = require('./Acme');
const DeSec = require('./DeSec');
const DoorRequest = require('./DoorRequest');
const CertificateLists = require('./CertificateLists');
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
/** The longest an authority can put off the next try. */
const LONGEST_WISH_SECONDS = 7 * 24 * 3600;
/** How many networks are served at a time. One can take minutes, when name servers do not answer. */
const AT_ONCE = 4;
/**
 * A turn is due when its time has come, and also when it is further away than any pause: it was set by a clock that was
 * ahead, and the certificate would run out before it comes.
 */
const isDue = (column) => `(${column} <= NOW() OR ${column} > NOW() + INTERVAL '8 days')`;
/** After this long, what the door should have done is overdue (AlertService). */
const LATE_MS = 3 * 24 * 3600 * 1000;
/** Problems that only the person can end. */
const theirs = ['no_cname', 'no_caa', 'open_caa', 'other_caa', 'private_ending'];

let pace = { proof: 5000, authority: { tries: 60, every: 2000 } };

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const trouble = (code, message) => Object.assign(new Error(message), { code });
const directoryUrl = () => process.env.SOVEREIGN_ACME_DIRECTORY || DIRECTORY;
const bare = (name) => String(name).toLowerCase().replace(/\.$/, '');

/** Where no name server of a public domain is: whoever holds the domain could have this server ask around at home. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3]
]) {
  NOT_PUBLIC.addSubnet(net, bits);
}

const READ = `SELECT c.*, o.door_node_id, o.door_since, o.search_domain, o.slug AS org_slug, n.node_capabilities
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
      const addresses = found
        .flatMap((f) => (f.status === 'fulfilled' ? f.value : []))
        .filter((a) => !NOT_PUBLIC.check(a));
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
  const [cname] = recordsOf(row);
  // First, and whatever the CNAME says: links ask for this answer alone.
  const caa = await lookAtCaa(row).catch((err) => err);
  const targets = await look(cname.name, 'resolveCname');
  const others = caa instanceof Error ? row.other_records : caa.others;
  if (!targets.some((t) => bare(t) === cname.value)) return { problem: 'no_cname', others };
  if (caa instanceof Error) throw caa;
  return { problem: caa.problem || (others.length > 0 && !row.accepted_records ? 'other_caa' : null), others };
}

/** Reads the CAA records, and writes down whether ours alone lets somebody order for these names (Links.reasonOf). */
async function lookAtCaa(row) {
  const [, caa] = recordsOf(row);
  const found = (await look(caa.name, 'resolveCaa')).flatMap((r) =>
    ['issue', 'issuewild']
      .filter((tag) => r[tag] !== undefined)
      .map((tag) => ({ tag, value: r[tag], ...readCaa(r[tag]) }))
  );
  const isOurs = (r) => r.who === row.authority && r.conditions.accounturi === row.account_url;
  const others = [...new Set(found.filter((r) => r.who !== '' && !isOurs(r)).map((r) => `${r.tag} ${r.value}`))]
    .map((r) => r.slice(0, 300))
    .sort();
  let problem = null;
  // As `issuewild` alone it would leave the single names open to every authority (RFC 8659).
  if (!found.some((r) => r.tag === 'issue' && isOurs(r))) problem = 'no_caa';
  else if (!found.filter(isOurs).every((r) => r.conditions.validationmethods === 'dns-01')) problem = 'open_caa';
  await getPgPool().query(
    `UPDATE door_certificates SET only_ours_for = $3, caa_read_at = NOW(), caa_too_old = FALSE
      WHERE organization_id = $1 AND account_url = $2`,
    [row.organization_id, row.account_url, problem || others.length > 0 ? null : nameOf(row)]
  );
  return { problem, others };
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

/**
 * Whether the door is days behind though nothing failed: it does not use a certificate it has the key of, or did not ask for
 * the next in time. The page says so, and AlertService asks the same of the database.
 */
function isLate(row, now = Date.now()) {
  if (!row.door_node_id || !row.chain || row.failing_since || now - (row.door_since || 0) < LATE_MS) return false;
  const from = row.not_before.getTime();
  if (now > from + ((row.not_after.getTime() - from) * 2) / 3 + LATE_MS) return true;
  // A device that got the door and says nothing is an alert of its own.
  const hasKey = row.request_key === row.chain_key && row.request_node === row.door_node_id;
  return hasKey && row.in_use !== row.fingerprint && now > from + LATE_MS;
}

/** What the authority sent, if it is what was asked for: the key of the door, one name, and good now. */
function readChain(text, row) {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g) || [];
  if (blocks.length < 1 || blocks.length > 6 || text.length > 60_000) {
    throw trouble('authority_answer', 'the authority sent no certificate');
  }
  const [leaf, ...above] = blocks.map((block) => new crypto.X509Certificate(block));
  // The door refuses a chain in which one did not sign the one before it, as a browser does.
  if (!above.every((one, i) => [leaf, ...above][i].verify(one.publicKey))) {
    throw trouble('authority_answer', 'the authority sent a chain that does not hold together');
  }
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

/** Minutes until the next try, after so many that failed. */
const pauseAfter = (attempts) => Math.min(5 * 2 ** Math.min(attempts, 12), LONGEST_PAUSE_MINUTES);

/** One organisation's turn. The next try is set before anything outside is asked, so a crash does not ask in a circle. */
async function attempt(row) {
  const pool = getPgPool();
  const org = row.organization_id;
  const pause = pauseAfter(row.attempts);
  const claimed = await pool.query(
    `UPDATE door_certificates SET attempts = attempts + 1, next_try_at = NOW() + $2::int * INTERVAL '1 minute',
            known_keys = CASE WHEN $3 = ANY(known_keys) THEN known_keys ELSE known_keys || $3::text END
      WHERE organization_id = $1 AND ${isDue('next_try_at')}`,
    [org, pause, CertificateLists.nameOfKey(row.request_key)]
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
              attempts = CASE WHEN $4 THEN 0 ELSE attempts END,
              next_try_at = GREATEST(next_try_at, NOW() + $5::int * INTERVAL '1 second')
        WHERE organization_id = $1`,
      [org, code, err.detail || null, waits, Math.min(err.later || 0, LONGEST_WISH_SECONDS)]
    );
    return false;
  }
}

/** Orders what is due. Networks that share a place for the proof take turns, or one would write over the other's. */
async function sweep() {
  const { rows } = await getPgPool().query(`${READ} WHERE ${isDue('c.next_try_at')} ORDER BY c.next_try_at`);
  const due = rows.filter((row) => isServed(row) && needsOne(row));
  const places = [...new Set(due.map((row) => row.proof_domain))];
  let made = 0;
  const work = async () => {
    for (let place = places.shift(); place; place = places.shift()) {
      for (const { organization_id: org } of due.filter((row) => row.proof_domain === place)) {
        // As it is now: the one before may have taken minutes.
        const row = await readRow(org);
        if (row && isServed(row) && needsOne(row) && (await attempt(row))) made++;
      }
    }
  };
  const ends = await Promise.allSettled(Array.from({ length: AT_ONCE }, work));
  const broken = ends.find((e) => e.status === 'rejected');
  if (broken) throw broken.reason;
  return made;
}

/** Looks in the public lists for the networks that want it. Before our own certificate is there, nobody outside is asked. */
async function sweepLists() {
  const { rows } = await getPgPool().query(`${READ} WHERE c.watch_lists AND ${isDue('c.lists_next_at')}`);
  for (const row of rows) {
    if (!isPublicEnding(endingOf(row)) || !row.chain || row.name !== nameOf(row)) {
      // Nobody is asked, so nothing fails.
      if (row.lists_failing_since) await CertificateLists.failed(row.organization_id, false);
      continue;
    }
    try {
      await CertificateLists.look(row.organization_id, endingOf(row));
    } catch (err) {
      logger.warn(`[DOOR] the lists of certificates were not read for ${row.organization_id}: ${err.message}`);
      await CertificateLists.failed(row.organization_id);
    }
  }
}

const MOVED = `(request_node <> $6::text
  AND COALESCE(rest_ended_at, '-infinity') < NOW() - INTERVAL '${REST_HOURS} hours')`;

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
  // How long the authority asked to wait was said to an order for other names, or for another device. The usual pause stays.
  const isOther =
    row.request_node !== nodeId || !DoorRequest.write(nameOf(row), row.request_key, row.request_signature);
  await getPgPool().query(
    // The names have another ending, or another device has the door: that is another certificate, and does not wait for the
    // rest after the last. A move does this once in that time, or moving to and fro would use up what an authority gives.
    `UPDATE door_certificates SET request_key = $2, request_signature = $3, in_use = NULLIF($4, ''), request_node = $6::text,
            next_try_at = CASE WHEN attempts = 0 AND (name <> $5::text OR ${MOVED}) THEN NOW()
                               WHEN $7 THEN LEAST(next_try_at, NOW() + $8::int * INTERVAL '1 minute')
                               ELSE next_try_at END,
            rest_ended_at = CASE WHEN attempts = 0 AND ${MOVED} THEN NOW() ELSE rest_ended_at END
      WHERE organization_id = $1`,
    [
      row.organization_id,
      said.public_key,
      said.signature,
      said.in_use || '',
      nameOf(row),
      nodeId,
      isOther && row.attempts > 0,
      pauseAfter(Math.max(row.attempts - 1, 0))
    ]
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
    late: isLate(row),
    others: row.other_records,
    accepted: row.accepted_records,
    door_asked: Boolean(row.request_key) && row.request_node === row.door_node_id,
    problem: row.problem,
    detail: row.detail,
    failing_since: row.failing_since,
    next_try_at: row.next_try_at,
    lists: CertificateLists.overview(row, endingOf(row))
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
  await keepProblem(row, problem);
  return { problem, accepted };
}

/**
 * Writes down what a look at the records found. The pause after a refusal of the authority stays, and so does the rest after a
 * certificate: who asks too often is not answered for a week.
 */
const keepProblem = (row, problem) =>
  getPgPool().query(
    `UPDATE door_certificates SET problem = $2::text, detail = NULL, next_try_at = CASE WHEN attempts > 0 OR name = $3::text THEN next_try_at ELSE NOW() END
      WHERE organization_id = $1 AND (attempts = 0 OR $2::text IS NOT NULL)`,
    [row.organization_id, problem, nameOf(row)]
  );

const HAS_LINKS = `EXISTS (SELECT 1 FROM service_links l WHERE l.organization_id = c.organization_id AND l.ends_at > NOW())`;
const UNSEEN = `(c.records_seen_at IS NULL OR c.records_seen_at NOT BETWEEN NOW() - INTERVAL '1 day' AND NOW())`;

/**
 * Looks at the records once a day while a link runs (ADR 0092): a certificate is renewed after two months, and somebody else could
 * be let in meanwhile. What it finds closes the links or opens them again (Links.reasonOf). While something is wrong, or the name
 * servers do not answer, it looks again after an hour. Silence changes nothing for three days. Then no link is given out until the
 * CAA records could be read again.
 */
async function watchRecords() {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `UPDATE door_certificates c SET records_seen_at = NOW() - INTERVAL '23 hours',
            caa_read_at = CASE WHEN c.caa_read_at > NOW() THEN NOW() ELSE c.caa_read_at END
      WHERE ${UNSEEN} AND (c.caa_too_old OR ${HAS_LINKS}) RETURNING c.organization_id`
  );
  for (const { organization_id: org } of rows) {
    try {
      const row = await readRow(org);
      if (!row) continue;
      const { problem, others } = await lookAtRecords(row);
      await noteOthers(row, others);
      await keepProblem(row, problem);
      if (problem || others.length > 0) continue;
      await pool.query('UPDATE door_certificates SET records_seen_at = NOW() WHERE organization_id = $1', [org]);
    } catch (err) {
      logger.warn(`[DOOR] the records of ${org} could not be looked at: ${err.message}`);
    }
  }
  await pool.query(
    `UPDATE door_certificates c SET caa_too_old = TRUE
      WHERE NOT c.caa_too_old AND COALESCE(c.caa_read_at, '-infinity') < NOW() - INTERVAL '3 days' AND ${HAS_LINKS}`
  );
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
    getDistributedLeaderService()
      .executeAsLeader('certificate-lists', sweepLists)
      .catch(() => {});
    getDistributedLeaderService()
      .executeAsLeader('door-records', watchRecords)
      .catch(() => {});
  }, intervalMs);
  timer.unref();
}

module.exports = {
  isPublic: (address) => !NOT_PUBLIC.check(address),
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
  sweepLists,
  watchRecords,
  startSweeper,
  /** For tests: how long to wait between two looks. */
  setPace: (value) => {
    pace = value;
  }
};
