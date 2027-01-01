// What a session without the hidden groups open reads of the log is the same in shape and words, however it was opened.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { setupTestDatabase } = require('./helpers/db');
const AuditReader = require('../services/AuditReader');
const { createApp } = require('../server');
const { logAuditEvent, settleAuditWrites } = require('../utils/audit');

const ORG = 'org-reader';
const PASSWORDS = {
  password_hash: 'Everyday-Pass-1!',
  password_hash_root: 'Second-Pass-1!',
  password_hash_stealth_wipe: 'Third-Pass-1!'
};
const NEVER = /duress|stealth|stegano|vault|hidden|wipe|erase|destroy|dark/i;
const FOR_EVERYBODY = ['/api/audit/events', '/api/stats/audit-logs', '/api/privacy', '/api/risk/events'];
const PLACES = {
  owner: [...FOR_EVERYBODY, '/api/risk/dashboard', '/api/alerts', '/api/alerts/log'],
  platform: [
    ...FOR_EVERYBODY,
    '/api/alerts',
    '/api/alerts/log',
    '/api/audit/export',
    '/api/audit/export?format=csv',
    '/api/audit/verify',
    // Asked for a part beyond the end, it must not say where the end is.
    '/api/audit/verify?from=100000',
    '/api/audit/checkpoints',
    '/api/audit/recovery-proof/latest'
  ]
};

/** The keys of an answer, without what it says. */
function shape(value) {
  if (Array.isArray(value)) return [...new Set(value.map((one) => JSON.stringify(shape(one))))].sort();
  if (value === null || typeof value !== 'object') return '';
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => key !== 'details' && key !== 'metadata_json')
      .map((key) => [key, shape(value[key])])
  );
}

describe('the log for a session without the hidden groups open', () => {
  let db;
  let app;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const signIn = async (username, password) => {
    const response = await request(app).post('/api/auth/login').send({ username, password });
    assert.equal(response.status, 200, response.text);
    await settleAuditWrites();
    return response.body.token;
  };
  const get = async (token, path) => {
    const response = await request(app).get(path).set('Authorization', `Bearer ${token}`);
    assert.equal(response.status, 200, `${path}: ${response.text}`);
    return response;
  };

  /** An organization with a person and a device that is hidden. */
  async function seed(who, role, org) {
    const [plain, root, third] = await Promise.all(Object.values(PASSWORDS).map((word) => bcrypt.hash(word, 4)));
    await db.pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open') ON CONFLICT DO NOTHING`,
      [org]
    );
    await db.pool.query(
      `INSERT INTO users (id, username, email, password_hash, password_hash_root, password_hash_stealth_wipe, role, organization_id)
       VALUES ($1::varchar, $1::varchar, $1::varchar || '@reader.test', $2, $3, $4, $5, $6)`,
      [who, plain, root, third, role, org]
    );
    await db.pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::varchar, $1::varchar, $2, 'owner')`,
      [who, org]
    );
    await db.pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, 'Dark', 'dark', '100.64.99.0/24', TRUE)`,
      [`cmp-${who}-x`, org]
    );
    await db.pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1, $2, $3, $4, 'Dark box', $5, $6::varchar, $6::varchar || '::')`,
      [
        `nod-${who}-x`,
        who,
        org,
        `cmp-${who}-x`,
        Buffer.alloc(32, who).toString('base64'),
        `100.64.99.${who.length + role.length}`
      ]
    );
    await db.pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1, $2, $3, 'Plain box', $4, $5::varchar, $5::varchar || '::')`,
      [
        `nod-${who}-p`,
        who,
        org,
        Buffer.alloc(32, `${who}p`).toString('base64'),
        `100.64.98.${who.length + role.length}`
      ]
    );
    await logAuditEvent({
      eventType: 'POSTURE_VIOLATION',
      organizationId: org,
      targetType: 'node',
      targetId: `nod-${who}-p`,
      message: 'The disk is not encrypted'
    });
    await logAuditEvent({
      eventType: 'NODE_APPROVE',
      organizationId: org,
      actorUserId: who,
      actorUsername: who,
      targetType: 'node',
      targetId: `nod-${who}-x`,
      message: `Device nod-${who}-x approved`
    });
  }

  for (const [kind, role, org] of [
    ['owner', 'user', ORG],
    ['platform', 'super-admin', 'org-default']
  ]) {
    it(`is the same for the ${kind}, whichever way in was used`, async () => {
      const who = `usr-reader-${kind}`;
      await seed(who, role, org);
      if (kind === 'platform') {
        const token = await signIn(who, PASSWORDS.password_hash);
        await request(app).post('/api/audit/checkpoints').set('Authorization', `Bearer ${token}`).expect(201);
      }
      const read = async (token) => {
        const answers = {};
        for (const path of PLACES[kind]) answers[path] = await get(token, path);
        return answers;
      };
      const before = await read(await signIn(who, PASSWORDS.password_hash));
      const after = await read(await signIn(who, PASSWORDS.password_hash_stealth_wipe));
      const { rows } = await db.pool.query('SELECT 1 FROM nodes WHERE id = $1', [`nod-${who}-x`]);
      assert.equal(rows.length, 0, 'the password did what it is for');
      const { rows: written } = await db.pool.query(
        "SELECT message FROM audit_events WHERE event_type = 'DURESS_STEALTH_WIPE' AND actor_user_id = $1",
        [who]
      );
      assert.equal(written.length, 1, 'and it stands in the log');

      for (const path of PLACES[kind]) {
        assert.doesNotMatch(after[path].text, NEVER, path);
        assert.doesNotMatch(JSON.stringify(after[path].headers), NEVER, path);
        assert.deepEqual(shape(after[path].body), shape(before[path].body), path);
        if (path.includes('privacy')) assert.ok(!('events' in (after[path].body.history ?? {})), 'nothing is counted');
        if (path.includes('audit')) {
          const text = after[path].text;
          assert.doesNotMatch(
            text,
            /sequence|entry_hash|prev_hash|_count|_events"|"checkpoint_hash|last_event_id/,
            path
          );
        }
      }
      // One more: the signing in itself, and nothing beside it that is counted.
      const events = (answers) => answers['/api/audit/events'].body.audit_logs;
      const added = events(after).length - events(before).length;
      assert.equal(added, 1);
      assert.equal(events(after)[0].event_type, 'AUTH_LOGIN');
      for (const entry of events(after)) assert.match(entry.id, /^audit-[0-9a-f]{24}$/);
      // Seen in more than one place, and nowhere with the running number of the log.
      const { events: risks } = after['/api/risk/events'].body;
      assert.ok(risks.length > 0);
      for (const risk of risks) assert.match(String(risk.id), /^[0-9a-f]{24}$/);
      if (kind === 'platform') {
        assert.equal(after['/api/audit/export'].body.complete, false);
        assert.match(after['/api/audit/export?format=csv'].headers['content-disposition'], /not_complete/);
        assert.deepEqual(after['/api/audit/verify?from=100000'].body, after['/api/audit/verify'].body);
        assert.equal(after['/api/audit/verify'].body.verification.valid, true);
      }
    });
  }

  it('does not count the entries in what the trial of a restore left in the log', () => {
    const entry = { metadata_json: { eventsVerified: 412, trial: 'one' } };
    assert.deepEqual(AuditReader.details(entry), { trial: 'one' });
  });

  it('has what the person did themselves once the hidden groups are open, and no numbers there either', async () => {
    const who = 'usr-reader-platform';
    const plain = (await get(await signIn(who, PASSWORDS.password_hash), '/api/audit/events')).body.audit_logs;
    const token = await signIn(who, PASSWORDS.password_hash_root);
    const { audit_logs: logs } = (await get(token, '/api/audit/events')).body;
    const wiped = logs.filter((entry) => entry.event_type === 'DURESS_STEALTH_WIPE');
    assert.equal(wiped.length, 1);
    assert.equal(wiped[0].actor_user_id, who);
    assert.doesNotMatch(wiped[0].message, /\d+ (hidden|device)/);
    assert.deepEqual(shape(logs), shape(plain));
    for (const path of PLACES.platform) {
      const { text } = await get(token, path);
      if (path.includes('audit')) {
        assert.doesNotMatch(text, /sequence|entry_hash|prev_hash|_count|_events"|"checkpoint_hash|last_event_id/, path);
      }
    }
    assert.equal((await get(token, '/api/audit/export')).body.complete, false);
    assert.ok(!('events' in (await get(token, '/api/privacy')).body.history));
  });
});
