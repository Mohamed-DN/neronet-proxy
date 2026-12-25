// The certificate of the door (ADR 0066): what is asked for, of whom, and what is believed. The authority itself is
// Pebble, in scripts/dev/test-door.py.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { Acme, AcmeError, secondsOf } = require('../services/Acme');
const AlertService = require('../services/AlertService');
const DoorCertificates = require('../services/DoorCertificates');
const DeSec = require('../services/DeSec');
const DoorRequest = require('../services/DoorRequest');
const NetmapService = require('../services/NetmapService');
const FIXTURE = require('../../../pkg/door/testdata/request.json');

const ORG = 'org-default';
const PASSWORD = 'a password of the administrator';
const STRONG = 'token-for-the-whole-account';
const NARROW = 'token-for-one-record-only';
const ACCOUNT = 'https://authority.example/acct/7';
const CERTIFICATE = '/api/services/door/certificate';
const NAME = '*.casa.example.com';

/** What a door does: a key, and its signature over the request for a name. */
function doorKey(name = NAME) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    public_key: spki.toString('base64'),
    signature: crypto.sign('sha256', DoorRequest.signedPart(name, spki), privateKey).toString('base64')
  };
}

describe('the request for a certificate', () => {
  it('has the bytes the door signed', () => {
    const key = Buffer.from(FIXTURE.public_key, 'base64');
    assert.strictEqual(DoorRequest.signedPart(FIXTURE.name, key).toString('base64'), FIXTURE.signed);
    const made = DoorRequest.write(FIXTURE.name, FIXTURE.public_key, FIXTURE.signature);
    const read = execFileSync('openssl', ['req', '-inform', 'DER', '-noout', '-verify', '-text'], {
      input: made,
      stdio: ['pipe', 'pipe', 'ignore']
    }).toString();
    assert.match(read, /Subject: *\n/);
    assert.match(read, /DNS:\*\.home\.example\.org\n/);
  });

  it('is none for another name, another key, or a key of another kind', () => {
    const { public_key: key, signature } = FIXTURE;
    assert.strictEqual(DoorRequest.write('*.example.org', key, signature), null);
    assert.strictEqual(DoorRequest.write(FIXTURE.name, doorKey().public_key, signature), null);
    assert.strictEqual(DoorRequest.write(FIXTURE.name, key, 'AAAA'), null);
    assert.strictEqual(DoorRequest.write(FIXTURE.name, undefined, signature), null);
    const off = Buffer.from(key, 'base64');
    off[off.length - 1] ^= 1; // no point of the curve
    assert.strictEqual(DoorRequest.write(FIXTURE.name, off.toString('base64'), signature), null);
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const spki = other.publicKey.export({ type: 'spki', format: 'der' });
    const signed = crypto.sign('sha256', DoorRequest.signedPart(NAME, spki), other.privateKey);
    assert.strictEqual(DoorRequest.write(NAME, spki.toString('base64'), signed.toString('base64')), null);
  });
});

describe('the certificate of the door', () => {
  let db;
  let pool;
  let app;
  let admin;
  let home;
  let other;
  let desec;
  let records;
  let sign;
  let ordered;
  let certificateOf;
  const real = { fetch: global.fetch, order: Acme.prototype.order, links: Acme.prototype.links };
  real.register = Acme.prototype.register;
  real.Resolver = dns.Resolver;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'door-'));

  async function enrol(name, ...capabilities) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, capabilities }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET name = $2 WHERE id = $1', [id, name]);
    return { id, credential: res.body.credential };
  }

  const row = async () => (await pool.query('SELECT * FROM door_certificates')).rows[0];
  const change = (set) => pool.query(`UPDATE door_certificates SET ${set}`);
  const turnOn = (body = {}) =>
    admin('post', CERTIFICATE, { desec_token: STRONG, agreed: true, current_password: PASSWORD, ...body });
  const beat = (node, door_request) =>
    request(app).post('/v4/control/heartbeat').set('Authorization', `Bearer ${node.credential}`).send({
      node_id: node.id,
      endpoints: [],
      active_circuits: 0,
      cpu_usage_pct: 0,
      memory_usage_mb: 0,
      door_request
    });
  const asks = async (node, key, inUse) => {
    const res = await beat(node, {
      public_key: key.public_key,
      signature: key.signature,
      ...(inUse ? { in_use: inUse } : {})
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  };
  const mapOf = async (node) => (await NetmapService.buildNetmap(node.id)).self;

  before(async () => {
    DeSec.setGap(1);
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-door', 'usr-door', 'usr-door', $2, 'admin', $1)`,
      [ORG, await bcrypt.hash(PASSWORD, 4)]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-door', 'usr-door', $1, 'admin')",
      [ORG]
    );
    const token = await issueConsoleTestToken({
      sub: 'usr-door',
      id: 'usr-door',
      username: 'usr-door',
      role: 'admin',
      organization_id: ORG
    });
    admin = (method, url, body) => {
      const r = request(app)[method](url).set('Authorization', `Bearer ${token}`);
      return body ? r.send(body) : r;
    };
    home = await enrol('home', 'https-door-v1');
    other = await enrol('other', 'https-door-v1');

    const openssl = (...args) => execFileSync('openssl', args, { cwd: folder, stdio: 'ignore' });
    openssl(
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-subj',
      '/CN=test'
    );
    certificateOf = (key, names = `DNS:${NAME}`, days = 90) => {
      fs.writeFileSync(path.join(folder, 'door.key'), key.pem);
      fs.writeFileSync(path.join(folder, 'ext'), `subjectAltName=${names}\n`);
      openssl('req', '-new', '-key', 'door.key', '-subj', '/', '-out', 'door.csr');
      openssl(
        'x509',
        '-req',
        '-in',
        'door.csr',
        '-CA',
        'ca.pem',
        '-CAkey',
        'ca.key',
        '-days',
        String(days),
        '-extfile',
        'ext',
        '-out',
        'door.pem'
      );
      return fs.readFileSync(path.join(folder, 'door.pem'), 'utf8');
    };
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM door_certificates');
    await pool.query('UPDATE organizations SET door_node_id = $2, search_domain = $3 WHERE id = $1', [
      ORG,
      home.id,
      'casa.example.com'
    ]);

    // deSEC, as far as it is asked here. `wide` is one that does not keep to its own rules.
    desec = { calls: [], domains: [], wide: false, broken: null };
    global.fetch = async (url, { method, headers, body }) => {
      const token = headers.Authorization.replace('Token ', '');
      const what = `${method} ${new URL(url).pathname.replace('/api/v1', '')}`;
      desec.calls.push({ what, token, body: body && JSON.parse(body) });
      const say = (status, value) => new Response(value === undefined ? null : JSON.stringify(value), { status });
      if (what === desec.broken) return say(400, {});
      if (token === STRONG) {
        if (what === 'GET /domains/')
          return say(
            200,
            desec.domains.map((name) => ({ name }))
          );
        if (what === 'POST /domains/') return say(201, JSON.parse(body));
        if (what === 'POST /auth/tokens/')
          return say(201, { id: '6b0f7b0a-1111-4222-8333-444455556666', token: NARROW });
        return say(what.startsWith('POST /auth/tokens/') ? 201 : 204);
      }
      if (token !== NARROW) return say(401, {});
      const isOurs =
        method === 'PUT' && JSON.parse(body).every((r) => r.subname === '_acme-challenge' && r.type === 'TXT');
      return isOurs || desec.wide ? say(200, []) : say(403, {});
    };

    records = { cname: undefined, caa: undefined };
    dns.Resolver = class {
      setServers() {}
      async resolveNs() {
        throw Object.assign(new Error('none'), { code: 'ENODATA' });
      }
      async resolveCname(name) {
        assert.strictEqual(name, '_acme-challenge.casa.example.com');
        if (records.cname) return records.cname;
        throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
      }
      async resolveCaa(name) {
        assert.strictEqual(name, 'casa.example.com');
        if (records.caa instanceof Error) throw records.caa;
        if (records.caa) return records.caa;
        throw Object.assign(new Error('none'), { code: 'ENODATA' });
      }
      async resolveTxt() {
        const last = desec.calls.filter((c) => c.what.startsWith('PUT')).at(-1);
        return last.body[0].records.map((r) => [r.replaceAll('"', '')]);
      }
    };

    ordered = [];
    sign = (name, key) => certificateOf(key);
    Acme.prototype.links = async () => ({
      meta: { caaIdentities: ['authority.example'], termsOfService: 'https://authority.example/terms' }
    });
    Acme.prototype.register = async function make() {
      this.url = ACCOUNT;
      return ACCOUNT;
    };
    Acme.prototype.order = async function order(name, csr, { prove, confirm }) {
      const undo = await prove('proof');
      ordered.push({ name, csr, url: this.url });
      try {
        await confirm();
        return await sign(name);
      } finally {
        await undo();
      }
    };
  });

  afterEach(() => {
    global.fetch = real.fetch;
    dns.Resolver = real.Resolver;
    Object.assign(Acme.prototype, { order: real.order, links: real.links, register: real.register });
  });

  after(async () => {
    fs.rmSync(folder, { recursive: true });
    await settleAuditWrites();
    await db.cleanup();
  });

  const inPlace = async () => {
    const { records: wanted } = (await admin('get', CERTIFICATE)).body;
    records = { cname: [`${wanted[0].value}.`], caa: [{ critical: 0, issue: wanted[1].value }] };
  };

  it('is got by nobody until an administrator wants it, agrees to the terms and gives the password', async () => {
    const off = await admin('get', CERTIFICATE);
    assert.deepStrictEqual([off.status, off.body.on], [200, false]);
    assert.strictEqual((await mapOf(home)).door_certificate, undefined);
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    assert.strictEqual((await turnOn({ current_password: 'wrong' })).status, 400);
    assert.strictEqual((await turnOn({ agreed: false })).body.code, 'terms');
    assert.strictEqual((await turnOn({ desec_token: 'a b\r\nc: d' })).body.code, 'desec_token');
    await pool.query("UPDATE organizations SET search_domain = 'casa.internal' WHERE id = $1", [ORG]);
    assert.strictEqual((await turnOn()).body.code, 'private_ending');
    await pool.query("UPDATE organizations SET search_domain = 'casa.example.com', door_node_id = NULL WHERE id = $1", [
      ORG
    ]);
    assert.strictEqual((await turnOn()).body.code, 'no_door');
    assert.deepStrictEqual([desec.calls.length, await row()], [0, undefined]);
    const terms = await admin('get', `${CERTIFICATE}/terms`);
    assert.deepStrictEqual(terms.body, { authority: 'authority.example', terms: 'https://authority.example/terms' });
  });

  it('keeps a token for one record, tries that it is one, and ends the strong one', async () => {
    const res = await turnOn();
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.token_forgotten, true);
    const rules = desec.calls.filter((c) => c.what.endsWith('/policies/rrsets/')).map((c) => c.body);
    const kept = await row();
    assert.match(kept.proof_domain, /^neronet-[0-9a-f]{20}\.dedyn\.io$/);
    assert.deepStrictEqual(rules, [
      { domain: null, subname: null, type: null, perm_write: false },
      { domain: kept.proof_domain, subname: '_acme-challenge', type: 'TXT', perm_write: true }
    ]);
    assert.strictEqual(desec.calls.at(-1).what, 'POST /auth/logout/');
    assert.deepStrictEqual(res.body.records, [
      { type: 'CNAME', name: '_acme-challenge.casa.example.com', value: `_acme-challenge.${kept.proof_domain}` },
      {
        type: 'CAA',
        name: 'casa.example.com',
        flags: 0,
        tag: 'issue',
        value: `authority.example; validationmethods=dns-01; accounturi=${ACCOUNT}`
      }
    ]);
    // Neither secret can be read in the table, the answer, or the trail.
    await settleAuditWrites();
    const trail = await pool.query('SELECT * FROM audit_events');
    const seen = JSON.stringify([kept, res.body, (await admin('get', CERTIFICATE)).body, trail.rows]);
    for (const secret of [STRONG, NARROW, 'PRIVATE KEY', PASSWORD]) assert.ok(!seen.includes(secret), secret);
    assert.strictEqual((await turnOn()).body.code, 'already_on');
  });

  it('keeps nothing when the token could do more, or deSEC says no', async () => {
    desec.wide = true;
    const wide = await turnOn();
    assert.deepStrictEqual([wide.status, wide.body.code], [502, 'desec_refused']);
    assert.ok(desec.calls.some((c) => c.what.startsWith('DELETE /auth/tokens/6b0f7b0a')));
    desec.wide = false;
    desec.domains = ['somebody.dedyn.io'];
    assert.strictEqual((await turnOn()).body.code, 'desec_taken');
    desec.domains = [];
    desec.broken = 'POST /domains/';
    assert.strictEqual((await turnOn()).body.code, 'desec_refused');
    assert.strictEqual((await turnOn({ desec_token: 'a-token-nobody-ever-made' })).body.code, 'desec_token');
    assert.strictEqual(await row(), undefined);
  });

  it('believes a request only from the device with the door, and only for the name of its network', async () => {
    await turnOn();
    const key = doorKey();
    await asks(other, key);
    assert.strictEqual((await row()).request_key, null);
    await asks(home, doorKey('*.example.com'));
    assert.strictEqual((await row()).request_key, null);
    await asks(home, key);
    assert.strictEqual((await row()).request_key, key.public_key);
    assert.deepStrictEqual((await mapOf(home)).door_certificate, { name: NAME });
    assert.strictEqual((await mapOf(other)).door_certificate, undefined);
    await pool.query("UPDATE nodes SET admission_hold = 'pending_approval' WHERE id = $1", [home.id]);
    assert.strictEqual((await mapOf(home)).door_certificate, undefined);
    await pool.query('UPDATE nodes SET admission_hold = NULL WHERE id = $1', [home.id]);
  });

  it('does not wait for a turn that a clock set far ahead, only for a real pause', async () => {
    await turnOn();
    await asks(home, doorKey());
    await change("next_try_at = NOW() + INTERVAL '7 days', problem = NULL");
    await DoorCertificates.sweep();
    assert.strictEqual((await row()).problem, null);
    await change("next_try_at = NOW() + INTERVAL '3 months'");
    await DoorCertificates.sweep();
    assert.strictEqual((await row()).problem, 'no_cname');
    assert.ok((await row()).next_try_at < new Date(Date.now() + 8 * 86_400_000));
  });

  it('orders nothing before both records are as they should be', async () => {
    await turnOn();
    await asks(home, doorKey());
    const problem = async () => {
      await change('next_try_at = NOW()');
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      return (await row()).problem;
    };
    assert.strictEqual(await problem(), 'no_cname');
    records.cname = ['_acme-challenge.somebody.dedyn.io'];
    assert.strictEqual(await problem(), 'no_cname');
    await inPlace();
    const [good] = records.caa;
    for (const [caa, want] of [
      [undefined, 'no_caa'],
      [[{ critical: 0, iodef: 'mailto:a@example.com' }], 'no_caa'],
      [[{ critical: 0, issue: ';' }], 'no_caa'],
      [[{ critical: 0, issue: 'letsencrypt.example' }], 'no_caa'],
      [[good, { critical: 0, issue: 'letsencrypt.example' }], 'other_caa'],
      [[good, { critical: 0, issuewild: 'authority.example' }], 'other_caa'],
      [[{ critical: 0, issue: `authority.example; accounturi=${ACCOUNT}` }], 'open_caa'],
      [[{ critical: 0, issue: `authority.example; validationmethods=dns-01; accounturi=${ACCOUNT}1` }], 'no_caa'],
      // Alone it says nothing of the single names.
      [[{ critical: 0, issuewild: good.issue }], 'no_caa'],
      [Object.assign(new Error('x'), { code: 'ESERVFAIL' }), 'dns_silent']
    ]) {
      records.caa = caa;
      assert.strictEqual(await problem(), want, JSON.stringify(caa));
    }
    assert.strictEqual(ordered.length, 0);
    // Waiting for a person is no failure of the renewal, a silent name server is one.
    assert.notStrictEqual((await row()).failing_since, null);
  });

  it('goes on beside records that the provider adds, once an administrator accepts them, and never without ours', async () => {
    await turnOn();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    await inPlace();
    const ours = records.caa;
    const theirs = [
      { critical: 0, issue: 'authority.example' },
      { critical: 0, issuewild: 'another.example' }
    ];
    records.caa = [...ours, ...theirs];
    const check = async (body) => (await admin('post', `${CERTIFICATE}/check`).send(body)).body;
    const told = async () => {
      await settleAuditWrites();
      const { rows } = await pool.query(
        `SELECT event_type, metadata_json->'records' AS records FROM audit_events
          WHERE event_type LIKE 'DOOR_CERTIFICATE_OTHERS%' ORDER BY id DESC LIMIT 1`
      );
      return [rows[0].event_type, rows[0].records];
    };
    const list = ['issue authority.example', 'issuewild another.example'];
    let said = await check({});
    assert.deepStrictEqual([said.problem, said.others, said.accepted], ['other_caa', list, null]);
    assert.deepStrictEqual(await told(), ['DOOR_CERTIFICATE_OTHERS_SEEN', list]);
    // Only what the administrator saw is accepted.
    assert.strictEqual((await check({ accept_others: list })).code, 'own_password_needed');
    said = await check({ accept_others: list.slice(1), current_password: PASSWORD });
    assert.deepStrictEqual([said.problem, said.accepted], ['other_caa', null]);
    assert.strictEqual(
      (await admin('post', `${CERTIFICATE}/check`).send({ accept_others: true, current_password: PASSWORD })).status,
      400
    );
    said = await check({ accept_others: list, current_password: PASSWORD });
    assert.deepStrictEqual([said.problem, said.accepted], [null, list]);
    assert.deepStrictEqual(await told(), ['DOOR_CERTIFICATE_OTHERS', list]);
    records.caa = theirs;
    assert.strictEqual((await check({})).problem, 'no_caa');
    // One more does not stop what is due, and is written down.
    records.caa = [...theirs, ...ours, { critical: 0, issue: 'third.example' }];
    await change('next_try_at = NOW()');
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    assert.deepStrictEqual(await told(), ['DOOR_CERTIFICATE_OTHERS_SEEN', ['issue third.example']]);
    assert.deepStrictEqual((await admin('get', CERTIFICATE)).body.others, [...list, 'issue third.example'].sort());
  });

  it('orders nothing for a device that no longer has the door', async () => {
    await turnOn();
    await inPlace();
    await asks(home, doorKey());
    const moveTo = (node) => pool.query('UPDATE organizations SET door_node_id = $2 WHERE id = $1', [ORG, node.id]);
    try {
      await moveTo(other);
      await change('next_try_at = NOW()');
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      assert.strictEqual((await admin('get', CERTIFICATE)).body.door_asked, false);
      assert.strictEqual(ordered.length, 0);

      const key = doorKey();
      await asks(other, key);
      sign = () => certificateOf(key);
      // Moved back while the proof is on its way: the order is not finished.
      const { order } = Acme.prototype;
      let signed = 0;
      sign = () => ((signed += 1), certificateOf(key));
      Acme.prototype.order = async function moved(name, csr, how) {
        await moveTo(home);
        return order.call(this, name, csr, how);
      };
      await change('next_try_at = NOW()');
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      assert.deepStrictEqual([signed, (await row()).chain], [0, null]);

      Acme.prototype.order = order;
      await moveTo(other);
      await change('next_try_at = NOW()');
      assert.strictEqual(await DoorCertificates.sweep(), 1);
    } finally {
      await moveTo(home);
    }
  });

  it('asks once more just before the certificate is made, also when no proof is needed', async () => {
    const asked = [];
    const answers = {
      '/new': { location: '/order', said: { finalize: '/finalize', authorizations: ['/authorization'] } },
      '/authorization': { said: { status: 'valid' } },
      '/order': { said: { status: 'ready' } }
    };
    const acme = Object.assign(new Acme({ directory: 'https://authority.example/dir', key: Acme.newKey() }), {
      links: async () => ({ newOrder: '/new' }),
      post: async (url) => (asked.push(url), answers[url])
    });
    const confirm = async () => {
      asked.push('confirm');
      throw new Error('nobody wants it');
    };
    const prove = () => assert.fail('a proof was made');
    await assert.rejects(real.order.call(acme, NAME, Buffer.from('x'), { prove, confirm }), /nobody wants it/);
    assert.deepStrictEqual(asked, ['/new', '/authorization', '/order', 'confirm']);
  });

  it('orders once, gives the chain to the door alone, and rests', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual((await admin('post', `${CERTIFICATE}/check`)).body.problem, null);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    assert.deepStrictEqual([ordered.length, ordered[0].name, ordered[0].url], [1, NAME, ACCOUNT]);
    assert.strictEqual(desec.calls.at(-1).body[0].records.length, 0, 'the proof is left in the DNS');
    const { chain, fingerprint } = await row();
    assert.deepStrictEqual((await mapOf(home)).door_certificate, { name: NAME, chain });
    assert.strictEqual((await mapOf(other)).door_certificate, undefined);
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    const waiting = (await admin('get', CERTIFICATE)).body;
    assert.deepStrictEqual([waiting.in_use, waiting.problem, Boolean(waiting.until)], [false, null, true]);

    // The door uses it and asks for the next, which nobody orders yet.
    const next = doorKey();
    await asks(home, next, fingerprint);
    await change('next_try_at = NOW()');
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    assert.strictEqual((await admin('get', CERTIFICATE)).body.in_use, true);

    // A third of its time is left.
    await change("not_before = NOW() - INTERVAL '61 days', not_after = NOW() + INTERVAL '29 days'");
    sign = () => certificateOf(next);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    assert.strictEqual((await row()).chain_key, next.public_key);

    // A door that lost its directory has another key and no certificate. It waits for the rest to be over.
    const lost = doorKey();
    await asks(home, lost);
    sign = () => certificateOf(lost);
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    await change('next_try_at = NOW()');
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    assert.strictEqual(ordered.length, 3);
  });

  it('takes no certificate for another key, another name, or one that is over', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    for (const wrong of [
      () => certificateOf(doorKey()),
      () => certificateOf(key, 'DNS:*.example.com'),
      () => certificateOf(key, `DNS:${NAME},DNS:casa.example.com`),
      () => certificateOf(key) + certificateOf(doorKey()),
      () => 'nothing'
    ]) {
      sign = wrong;
      await change('next_try_at = NOW(), attempts = 0');
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      const { chain, problem } = await row();
      assert.deepStrictEqual([chain, problem], [null, 'authority_answer']);
    }
  });

  it('waits longer after each refusal, whoever asks, and tells the administrators after three days', async () => {
    await turnOn();
    await inPlace();
    await asks(home, doorKey());
    sign = () => {
      throw new AcmeError('authority_later', 'the authority answered 429', 'too many certificates');
    };
    const pauses = [];
    for (let i = 0; i < 10; i++) {
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      const { rows } = await pool.query(
        'SELECT ROUND(EXTRACT(EPOCH FROM next_try_at - NOW()) / 60) AS m FROM door_certificates'
      );
      pauses.push(Number(rows[0].m));
      await admin('post', `${CERTIFICATE}/check`);
      assert.strictEqual(await DoorCertificates.sweep(), 0, 'a person can ask too often');
      await change('next_try_at = NOW()');
    }
    assert.deepStrictEqual(pauses, [5, 10, 20, 40, 80, 160, 320, 640, 720, 720]);
    assert.strictEqual(ordered.length, 10);
    const said = (await admin('get', CERTIFICATE)).body;
    assert.deepStrictEqual([said.problem, said.detail], ['authority_later', 'too many certificates']);
    const open = async () =>
      (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'certificate').length;
    assert.strictEqual(await open(), 0);
    await change("failing_since = NOW() - INTERVAL '73 hours'");
    assert.strictEqual(await open(), 1);
    // Closed on purpose, there is nothing to renew.
    await pool.query('UPDATE organizations SET door_node_id = NULL WHERE id = $1', [ORG]);
    assert.strictEqual(await open(), 0);
  });

  it('tells them too when nobody asks for the next one, or the door does not use the one there is', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    const open = async () =>
      (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'certificate').length;
    const age = (days) =>
      change(`not_before = NOW() - INTERVAL '${days} days', not_after = NOW() + INTERVAL '${90 - days} days'`);
    await age(2);
    assert.strictEqual(await open(), 0);
    await age(4);
    assert.strictEqual(await open(), 1, 'the door never took it');
    // Another key, after a move or a loss: the door cannot take this one, and an order for its own follows.
    await change("request_key = 'another'");
    assert.strictEqual(await open(), 0);
    await change('request_key = chain_key');
    await change('in_use = fingerprint');
    assert.strictEqual(await open(), 0);
    await age(62);
    assert.strictEqual(await open(), 0);
    await age(64);
    assert.strictEqual(await open(), 1, 'the door is gone');
    // Closed on purpose, there is nothing to renew.
    await pool.query('UPDATE organizations SET door_node_id = NULL WHERE id = $1', [ORG]);
    assert.strictEqual(await open(), 0);
  });

  it('serves a network however many others wait for their door, and each once', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    const many = "SELECT 'org-idle-' || i AS id FROM generate_series(1, 25) i";
    await pool.query(`INSERT INTO organizations (id, name, slug) SELECT id, id, id FROM (${many}) m`);
    try {
      await pool.query(
        `INSERT INTO door_certificates (organization_id, directory, account_url, account_key, authority, proof_domain, proof_token, next_try_at)
         SELECT m.id, c.directory, c.account_url, c.account_key, c.authority, c.proof_domain, c.proof_token, NOW() - INTERVAL '1 day'
           FROM door_certificates c, (${many}) m`
      );
      const both = await Promise.all([DoorCertificates.sweep(), DoorCertificates.sweep()]);
      assert.deepStrictEqual([both[0] + both[1], ordered.length], [1, 1]);
    } finally {
      await pool.query("DELETE FROM organizations WHERE id LIKE 'org-idle-%'");
    }
  });

  it('rests after a certificate whatever is pressed, but not for another device with the door', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    // The door lost its key and asks with another.
    const lost = doorKey();
    await asks(home, lost);
    await admin('post', `${CERTIFICATE}/check`);
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    assert.strictEqual((await admin('get', CERTIFICATE)).body.other_key, true);

    const theirs = doorKey();
    await pool.query('UPDATE organizations SET door_node_id = $2 WHERE id = $1', [ORG, other.id]);
    await asks(other, theirs);
    sign = () => certificateOf(theirs);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    assert.strictEqual((await admin('get', CERTIFICATE)).body.other_key, false);
  });

  it('writes to deSEC slowly, and once more when that was too fast', async () => {
    const { fetch } = global;
    let refused = 0;
    global.fetch = (url, options) =>
      options.method === 'PUT' && refused++ === 1 ? new Response('{}', { status: 429 }) : fetch(url, options);
    assert.strictEqual((await turnOn()).status, 201);
  });

  it('lets a move of the door end the rest once, not to and fro', async () => {
    await turnOn();
    await inPlace();
    const [one, two] = [doorKey(), doorKey()];
    await asks(home, one);
    sign = () => certificateOf(one);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    const moveTo = (id) => pool.query('UPDATE organizations SET door_node_id = $2 WHERE id = $1', [ORG, id]);
    await moveTo(other.id);
    await asks(other, two);
    sign = () => certificateOf(two);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    await moveTo(home.id);
    await asks(home, one);
    sign = () => certificateOf(one);
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    await change("rest_ended_at = NOW() - INTERVAL '37 hours'");
    await moveTo(other.id);
    await asks(other, doorKey());
    assert.ok((await row()).next_try_at <= new Date());
  });

  it('tells the administrators of a device that has the door for days and never asks', async () => {
    await turnOn();
    const open = async () =>
      (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'certificate').length;
    const choose = (node_id) => admin('put', '/api/services/door', { node_id, current_password: PASSWORD });
    const chosen = (days) =>
      pool.query(`UPDATE organizations SET door_since = NOW() - INTERVAL '${days} days' WHERE id = $1`, [ORG]);
    await asks(home, doorKey());
    await change("created_at = NOW() - INTERVAL '9 days'");
    assert.strictEqual((await choose(other.id)).status, 200);
    assert.strictEqual(await open(), 0, 'it got the door just now');
    await chosen(4);
    assert.strictEqual((await choose(other.id)).status, 200);
    assert.strictEqual(await open(), 1, 'choosing it again is no new start');
    await asks(other, doorKey());
    assert.strictEqual(await open(), 0);

    // What failed before the door was closed is no news when it opens again.
    await change("failing_since = NOW() - INTERVAL '9 days'");
    await chosen(4);
    assert.strictEqual(await open(), 1);
    assert.strictEqual((await choose(null)).status, 200);
    assert.strictEqual((await choose(home.id)).status, 200);
    assert.strictEqual(await open(), 0);
  });

  it('says on the page what the alert is about', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    const both = async () => [
      (await admin('get', CERTIFICATE)).body.late,
      (await pool.query(AlertService.OPEN, [false, []])).rows.some((r) => r.kind === 'certificate')
    ];
    const age = (days) =>
      change(`not_before = NOW() - INTERVAL '${days} days', not_after = NOW() + INTERVAL '${90 - days} days'`);
    await pool.query('UPDATE organizations SET door_since = NULL WHERE id = $1', [ORG]);
    for (const [days, set, late] of [
      [2, 'in_use = NULL', false],
      [4, 'in_use = NULL', true],
      [4, "request_key = 'another'", false],
      [4, 'request_key = chain_key, in_use = fingerprint', false],
      [62, 'in_use = fingerprint', false],
      [64, 'in_use = fingerprint', true]
    ]) {
      await age(days);
      await change(set);
      assert.deepStrictEqual(await both(), [late, late], `${days} days, ${set}`);
    }
    await pool.query('UPDATE organizations SET door_since = NOW() WHERE id = $1', [ORG]);
    assert.deepStrictEqual(await both(), [false, false]);
  });

  it('serves a network while the name servers of another do not answer', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    const far = await enrol('far', 'https-door-v1');
    let free;
    const silent = new Promise((resolve) => (free = resolve));
    await pool.query(
      `INSERT INTO organizations (id, name, slug, search_domain, door_node_id)
       VALUES ('org-far', 'far', 'far', 'far.example.com', $1)`,
      [far.id]
    );
    await pool.query("UPDATE nodes SET organization_id = 'org-far' WHERE id = $1", [far.id]);
    const first = doorKey('*.far.example.com');
    await pool.query(
      `INSERT INTO door_certificates (organization_id, directory, account_url, account_key, authority, proof_domain, proof_token,
              request_node, request_key, request_signature, next_try_at)
       SELECT 'org-far', directory, account_url, account_key, authority, 'far.dedyn.io', proof_token, $1, $2, $3, NOW() - INTERVAL '1 day'
         FROM door_certificates`,
      [far.id, first.public_key, first.signature]
    );
    const { resolveCname } = dns.Resolver.prototype;
    dns.Resolver.prototype.resolveCname = (name) =>
      name.endsWith('.far.example.com') ? silent.then(() => []) : resolveCname(name);
    const sweep = DoorCertificates.sweep();
    try {
      const end = Date.now() + 5000;
      while (ordered.length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(ordered.length, 1);
    } finally {
      free();
      await sweep;
      await pool.query("DELETE FROM organizations WHERE id = 'org-far'");
    }
  });

  it('asks no name server at home, and only the authority itself', async () => {
    await turnOn();
    await asks(home, doorKey());
    let address = '192.168.1.1';
    const asked = [];
    dns.Resolver.prototype.resolveNs = async () => ['ns.example.com'];
    dns.Resolver.prototype.resolve4 = async () => [address];
    dns.Resolver.prototype.resolveSoa = async () => ({});
    dns.Resolver.prototype.setServers = (list) => asked.push(...list);
    await admin('post', `${CERTIFICATE}/check`);
    assert.deepStrictEqual(asked, []);
    address = '198.51.100.7';
    await admin('post', `${CERTIFICATE}/check`);
    assert.ok(asked.length > 0 && asked.every((a) => a === address));

    const acme = new Acme({ directory: 'https://authority.example/dir', key: Acme.newKey() });
    global.fetch = () => assert.fail('somebody else was asked');
    for (const url of [
      'https://192.168.1.1/order',
      'https://authority.example:8443/order',
      'http://authority.example/'
    ]) {
      await assert.rejects(acme.post(url, {}), { code: 'authority_answer' });
    }
  });

  it('waits as long as the authority says, but no more than a week', async () => {
    assert.deepStrictEqual(['120', '-1', 'soon', null].map(secondsOf), [120, 0, 0, 0]);
    assert.ok(Math.abs(secondsOf(new Date(Date.now() + 3600_000).toUTCString()) - 3600) <= 2);
    await turnOn();
    await inPlace();
    await asks(home, doorKey());
    for (const [later, hours] of [
      [3600 * 30, 30],
      [3600 * 24 * 365, 24 * 7]
    ]) {
      sign = () => {
        throw Object.assign(new AcmeError('authority_later', 'later'), { later });
      };
      await change('next_try_at = NOW()');
      assert.strictEqual(await DoorCertificates.sweep(), 0);
      assert.strictEqual(Math.round(((await row()).next_try_at - Date.now()) / 3600_000), hours);
    }
  });

  it('does not hold the names of today to a wait for the ones before', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => {
      throw Object.assign(new AcmeError('authority_later', 'later'), { later: 3600 * 24 * 6 });
    };
    assert.strictEqual(await DoorCertificates.sweep(), 0);
    const minutes = async () => Math.round(((await row()).next_try_at - Date.now()) / 60_000);
    // The same device with another key for the same names has to wait.
    await asks(home, doorKey());
    assert.strictEqual(await minutes(), 6 * 24 * 60);
    await pool.query("UPDATE organizations SET search_domain = 'villa.example.com' WHERE id = $1", [ORG]);
    await asks(home, doorKey('*.villa.example.com'));
    assert.strictEqual(await minutes(), 5);
  });

  it('counts one device that is silent once', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    await change(
      "not_before = NOW() - INTERVAL '9 days', not_after = NOW() + INTERVAL '81 days', created_at = NOW() - INTERVAL '9 days'"
    );
    await pool.query('UPDATE organizations SET door_node_id = $2, door_since = NULL WHERE id = $1', [ORG, other.id]);
    const open = (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'certificate');
    assert.deepStrictEqual(
      open.map((r) => r.subject.includes(':silent:')),
      [true]
    );
    assert.strictEqual((await admin('get', CERTIFICATE)).body.late, false);
  });

  describe('and the public lists of certificates', () => {
    const LISTS = `${CERTIFICATE}/lists`;
    const DAY = 24 * 3600_000;
    let entries;
    let asked;
    const entry = (id, key, names, more = {}) => ({
      id,
      pubkey_sha256: key,
      dns_names: names,
      issuer: { friendly_name: 'Another Authority' },
      not_before: new Date(Date.now() - DAY).toISOString(),
      not_after: new Date(Date.now() + 60 * DAY).toISOString(),
      server_auth: true,
      ...more
    });
    const [ONE, TWO] = ['1'.repeat(64), '2'.repeat(64)];
    const set = (body) => admin('post', LISTS, { current_password: PASSWORD, ...body });
    const strange = async () => (await admin('get', CERTIFICATE)).body.lists.strange;
    const rings = async () =>
      (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'certificate-found').length;
    const lookNow = async () => {
      await change('lists_next_at = NOW()');
      await DoorCertificates.sweepLists();
    };

    beforeEach(async () => {
      await turnOn();
      entries = [];
      asked = [];
      const elsewhere = global.fetch;
      global.fetch = async (url, how) => {
        const { origin, searchParams } = new URL(url);
        if (origin !== 'https://api.certspotter.com') return elsewhere(url, how);
        asked.push(searchParams.get('domain'));
        if (entries instanceof Error) throw entries;
        // Two at a time, after the one that was read last.
        const from = entries.findIndex((e) => e.id === searchParams.get('after')) + 1;
        return new Response(JSON.stringify(entries.slice(from, from + 2)));
      };
    });

    const withOwn = async () => {
      await inPlace();
      const key = doorKey();
      await asks(home, key);
      sign = () => certificateOf(key);
      assert.strictEqual(await DoorCertificates.sweep(), 1);
      return crypto.createHash('sha256').update(Buffer.from(key.public_key, 'base64')).digest('hex');
    };

    it('asks nobody before an administrator wants it, nor before the ending is public', async () => {
      await DoorCertificates.sweepLists();
      assert.strictEqual((await admin('post', LISTS, { watch: true })).status, 400, 'without the password');
      assert.strictEqual((await set({ watch: 'yes' })).status, 400);
      assert.strictEqual((await set({ watch: true })).body.lists.on, true);
      await DoorCertificates.sweepLists();
      assert.deepStrictEqual(asked, []);
      await withOwn();
      await DoorCertificates.sweepLists();
      assert.deepStrictEqual(asked, ['casa.example.com']);
      await DoorCertificates.sweepLists();
      assert.strictEqual(asked.length, 1, 'once a day');
      await change("lists_next_at = NOW() + INTERVAL '3 months'"); // by a clock that was ahead
      await DoorCertificates.sweepLists();
      assert.strictEqual(asked.length, 2);
      await set({ watch: false });
      await lookNow();
      assert.strictEqual(asked.length, 2);
    });

    it('finds one that nobody here ordered, and rings until somebody knows it', async () => {
      const own = await withOwn();
      await set({ watch: true });
      entries = [
        entry('a', own, [NAME]),
        entry('b', '3'.repeat(64), [
          'casa.example.com',
          'www.example.com',
          'a.b.casa.example.com',
          'xcasa.example.com'
        ]),
        entry('c', '4'.repeat(64), [NAME], { not_after: new Date(Date.now() - DAY).toISOString() }),
        entry('d', '5'.repeat(64), [NAME], { revoked: true }),
        entry('e', ONE, ['Photos.casa.example.com', 'www.example.com']),
        entry('f', ONE, ['photos.casa.example.com'], { not_after: new Date(Date.now() + 90 * DAY).toISOString() }),
        entry('g', TWO, [NAME])
      ];
      await lookNow();
      const found = await strange();
      assert.deepStrictEqual(
        found.map((one) => [one.key, one.names, one.issuer]),
        [
          [ONE, ['photos.casa.example.com'], 'Another Authority'],
          [TWO, [NAME], 'Another Authority']
        ]
      );
      assert.ok(new Date(found[0].until) > new Date(Date.now() + 80 * DAY));
      assert.strictEqual(await rings(), 2);

      assert.strictEqual((await set({ known: ['nonsense'] })).status, 400);
      assert.deepStrictEqual(
        (await set({ known: [ONE, '9'.repeat(64)] })).body.lists.strange.map((one) => one.key),
        [TWO]
      );
      assert.ok(!(await row()).known_keys.includes('9'.repeat(64)), 'a key that was never found is known');
      entries.push(entry('h', ONE, [NAME]));
      await lookNow();
      assert.deepStrictEqual(
        (await strange()).map((one) => one.key),
        [TWO]
      );
      assert.strictEqual(await rings(), 1);
      await settleAuditWrites();
      const { rows } = await pool.query("SELECT 1 FROM audit_events WHERE event_type = 'DOOR_CERTIFICATE_KNOWN'");
      assert.strictEqual(rows.length, 1);
    });

    it('keeps what it found when the lists are away, and says when it looked last', async () => {
      await withOwn();
      await set({ watch: true });
      entries = [entry('a', ONE, [NAME])];
      await lookNow();
      const { lists } = (await admin('get', CERTIFICATE)).body;
      assert.ok(Date.now() - new Date(lists.seen_at) < 60_000);
      entries = new Error('away');
      await lookNow();
      assert.deepStrictEqual((await admin('get', CERTIFICATE)).body.lists, { ...lists, failing: true });
      const silent = async () =>
        (await pool.query(AlertService.OPEN, [false, []])).rows.filter((r) => r.kind === 'lists-silent').length;
      assert.strictEqual(await silent(), 0);
      await change("lists_failing_since = NOW() - INTERVAL '4 days'");
      await lookNow();
      assert.strictEqual(await silent(), 1);
      const hours = Math.round(((await row()).lists_next_at - Date.now()) / 3600_000);
      assert.strictEqual(hours, 6);
      entries = [];
      await lookNow();
      assert.strictEqual(await silent(), 0);
      // Of the names there were before nothing is said.
      await pool.query("UPDATE organizations SET search_domain = 'villa.example.com' WHERE id = $1", [ORG]);
      assert.deepStrictEqual(await strange(), []);
      // Without a certificate for these nobody is asked, and nobody is told that the lists are silent.
      await change("lists_failing_since = NOW() - INTERVAL '4 days'");
      await lookNow();
      assert.strictEqual(await silent(), 0);
    });

    it('goes on where it stopped when there are many', async () => {
      await withOwn();
      await set({ watch: true });
      entries = Array.from({ length: 45 }, (_, i) => entry(`n${i}`, i.toString(16).padStart(64, '0'), [NAME]));
      await lookNow();
      assert.strictEqual((await strange()).length, 20);
      assert.strictEqual((await admin('get', CERTIFICATE)).body.lists.more, true);
      assert.strictEqual((await admin('get', CERTIFICATE)).body.lists.seen_at, null, 'not read to the end yet');
      // Those that were not kept come back once the first are known.
      for (let left = 45; left > 0; ) {
        const found = await strange();
        assert.ok(found.length > 0, `${left} were lost`);
        left -= found.length;
        await set({ known: found.map((one) => one.key) });
        for (let i = 0; i < 3; i++) await lookNow();
      }
      assert.deepStrictEqual(await strange(), []);
    });
  });

  it('reads no endless answer of deSEC', async () => {
    global.fetch = async () => new Response(`[${' '.repeat(1024 * 1024)}]`);
    assert.strictEqual((await turnOn()).body.code, 'desec_silent');
  });

  it('follows the ending of the names, without waiting for the rest', async () => {
    await turnOn();
    await inPlace();
    const key = doorKey();
    await asks(home, key);
    sign = () => certificateOf(key);
    assert.strictEqual(await DoorCertificates.sweep(), 1);
    await pool.query("UPDATE organizations SET search_domain = 'villa.example.com' WHERE id = $1", [ORG]);
    assert.deepStrictEqual((await mapOf(home)).door_certificate, { name: '*.villa.example.com' });
    const now = (await admin('get', CERTIFICATE)).body;
    assert.deepStrictEqual(
      [now.name, now.until, now.records[1].name],
      ['*.villa.example.com', null, 'villa.example.com']
    );
    await asks(home, doorKey('*.villa.example.com'));
    assert.ok((await row()).next_try_at <= new Date());
  });

  it('ends with the organisation’s wish, and says what is left in the domain', async () => {
    await turnOn();
    const { records: made } = (await admin('get', CERTIFICATE)).body;
    const res = await admin('delete', CERTIFICATE);
    assert.deepStrictEqual([res.status, res.body.records], [200, made]);
    assert.strictEqual(desec.calls.at(-1).what, 'POST /auth/logout/', 'the token for the record is still good');
    assert.strictEqual(await row(), undefined);
    assert.strictEqual((await mapOf(home)).door_certificate, undefined);
    assert.strictEqual((await admin('delete', CERTIFICATE)).body.code, 'not_on');
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT event_type FROM audit_events WHERE event_type LIKE 'DOOR_CERTIFICATE%' ORDER BY event_type DESC LIMIT 1"
    );
    assert.strictEqual(rows[0].event_type, 'DOOR_CERTIFICATE_STOPPED');
  });
});
