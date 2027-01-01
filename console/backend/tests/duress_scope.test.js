const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const config = require('../config/env');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { resolveAccessToken } = require('../services/SessionAuthority');

// Duress passwords are chosen by the account holder. Whatever one of them destroys
// must therefore be something that account could have destroyed through the normal
// API. Before this was enforced, any user could set their own "nuclear" password and
// sign in with it to run TRUNCATE TABLE nodes, users CASCADE: every organisation on
// the platform, gone, from the login form.

// A real Curve25519 public key is needed for the revocation to be recorded.
function wgKey(seed) {
  return Buffer.alloc(32, seed).toString('base64');
}

describe('Duress passwords are scoped to what their holder may delete', () => {
  let dbHelper;
  let pool;
  let app;

  const orgA = 'org-duress-a';
  const orgB = 'org-duress-b';
  const orgRegulated = 'org-duress-reg';

  async function addOrg(id, profile = 'standard') {
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy, profile)
       VALUES ($1, $1, $1, 'open', $2) ON CONFLICT (id) DO NOTHING`,
      [id, profile]
    );
  }

  async function addUser(id, orgId, orgRole, password = 'Standard-Pass-1!', platformRole = 'user') {
    const hash = await bcrypt.hash(password, 4);
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1, $1, $2, $3, $4, $5)`,
      [id, `${id}@duress.test`, hash, platformRole, orgId]
    );
    await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)`, [
      `mem-${id}`,
      id,
      orgId,
      orgRole
    ]);
    return await issueConsoleTestToken({ sub: id, id, username: id, role: platformRole, organization_id: orgId });
  }

  let ipCounter = 10;
  async function addNode(id, userId, orgId, { compartmentId = null, keySeed } = {}) {
    ipCounter += 1;
    await pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1, $2, $3, $4, $1, $5, $6, $7)`,
      [id, userId, orgId, compartmentId, wgKey(keySeed), `100.64.77.${ipCounter}`, `fd7a:115c:a1e0::77:${ipCounter}`]
    );
  }

  async function addCompartment(id, orgId, hidden) {
    ipCounter += 1;
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, $1, $1, $3, $4)`,
      [id, orgId, `100.64.${ipCounter}.0/24`, hidden]
    );
  }

  async function count(sql, params) {
    const res = await pool.query(sql, params);
    return Number(res.rows[0].n);
  }

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();

    await addOrg(orgA);
    await addOrg(orgB);
    await addOrg(orgRegulated, 'regulated');
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  describe('setup-passwords', () => {
    it('refuses to set duress passwords without the current password', async () => {
      const token = await addUser('usr-dp-nocur', orgA, 'member');

      const res = await request(app)
        .post('/api/auth/setup-passwords')
        .set('Authorization', `Bearer ${token}`)
        .send({ pwd_nuclear: 'Nuclear-Pass-1!' });

      assert.strictEqual(res.status, 400);
      const row = await pool.query('SELECT password_hash_nuclear_wipe FROM users WHERE id = $1', ['usr-dp-nocur']);
      assert.strictEqual(row.rows[0].password_hash_nuclear_wipe, null, 'nothing may be stored');
    });

    it('refuses a wrong current password', async () => {
      const token = await addUser('usr-dp-wrongcur', orgA, 'member');

      const res = await request(app)
        .post('/api/auth/setup-passwords')
        .set('Authorization', `Bearer ${token}`)
        .send({ current_password: 'not-the-password', pwd_standard: 'Taken-Over-1!' });

      assert.strictEqual(res.status, 400);
      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-dp-wrongcur', password: 'Standard-Pass-1!' });
      assert.strictEqual(login.status, 200, 'the original password must still work');
    });

    it('refuses a duress password equal to the ordinary one, which would make it unreachable', async () => {
      const token = await addUser('usr-dp-collide', orgA, 'member');

      const res = await request(app)
        .post('/api/auth/setup-passwords')
        .set('Authorization', `Bearer ${token}`)
        .send({ current_password: 'Standard-Pass-1!', pwd_nuclear: 'Standard-Pass-1!' });

      assert.strictEqual(res.status, 400);
    });

    describe('what is stored already', () => {
      const HASHES = {
        pwd_standard: 'password_hash',
        pwd_root: 'password_hash_root',
        pwd_stealth: 'password_hash_stealth_wipe',
        pwd_nuclear: 'password_hash_nuclear_wipe'
      };
      const OWN = 'Standard-Pass-1!';
      const OPENING = 'Opening-Pass-1!';
      const DURESS = 'Duress-Pass-1!';
      const STORED = { pwd_root: OPENING, pwd_stealth: DURESS, pwd_nuclear: 'Ending-Pass-1!' };

      /** Somebody with an ordinary session and the hidden passwords given. */
      async function person(id, stored = {}, org = orgA, role = 'member') {
        const token = await addUser(id, org, role);
        for (const [field, value] of Object.entries(stored)) {
          await pool.query(`UPDATE users SET ${HASHES[field]} = $1 WHERE id = $2`, [await bcrypt.hash(value, 4), id]);
        }
        return token;
      }
      const row = async (id) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
      const holds = async (id, field, value) => {
        const hash = (await row(id))[HASHES[field]];
        return hash !== null && bcrypt.compare(value, hash);
      };
      const setUp = (token, body, current = OWN) =>
        request(app)
          .post('/api/auth/setup-passwords')
          .set('Authorization', `Bearer ${token}`)
          .send({ current_password: current, ...body });
      const signIn = (username, password) => request(app).post('/api/auth/login').send({ username, password });
      const unlock = async (token, password = OPENING) =>
        request(app).post('/api/compartments/unlock').set('Authorization', `Bearer ${token}`).send({ password });
      const access = async (token) => (await resolveAccessToken(token)).user.sight;

      it('is never told: the same answer and the same work whatever there is', async () => {
        const requests = [
          { pwd_root: 'Brand-New-1!' },
          { pwd_root: DURESS },
          { pwd_standard: OPENING },
          { pwd_stealth: OPENING, pwd_nuclear: 'Brand-New-2!' },
          { remove: ['pwd_root'] },
          { remove: ['pwd_root', 'pwd_stealth', 'pwd_nuclear'] },
          { pwd_nuclear: OPENING, remove: ['pwd_stealth'] }
        ];
        const real = { compare: bcrypt.compare, hash: bcrypt.hash };
        for (const [i, body] of requests.entries()) {
          const seen = [];
          for (const stored of [{}, STORED]) {
            const id = `usr-dp-same-${i}-${seen.length}`;
            const token = await person(id, stored);
            const work = { compare: 0, hash: 0 };
            for (const kind of Object.keys(work)) {
              bcrypt[kind] = (...args) => {
                work[kind] += 1;
                return real[kind](...args);
              };
            }
            try {
              const { status, body: answer } = await setUp(token, body);
              seen.push({ status, answer, work });
            } finally {
              Object.assign(bcrypt, real);
            }
          }
          assert.deepStrictEqual(seen[0], seen[1], JSON.stringify(body));
          assert.deepStrictEqual([seen[0].status, seen[0].answer], [200, { success: true }]);
        }
      });

      it('makes room for a new one that is the same', async () => {
        const id = 'usr-dp-room';
        const token = await person(id, STORED);
        assert.strictEqual((await setUp(token, { pwd_nuclear: OPENING })).status, 200);
        assert.strictEqual(await holds(id, 'pwd_nuclear', OPENING), true);
        const now = await row(id);
        assert.deepStrictEqual([now.password_hash_root, now.hidden_place], [null, null]);
        assert.strictEqual(await holds(id, 'pwd_stealth', DURESS), true, 'the others stay');
      });

      it('can be taken away, but never the ordinary one', async () => {
        const id = 'usr-dp-remove';
        const token = await person(id, STORED);
        for (const body of [
          { remove: ['pwd_standard'] },
          { remove: ['pwd_other'] },
          { remove: 'pwd_root' },
          { remove: [['pwd_root']] },
          { remove: [] },
          { remove: ['pwd_root'], pwd_root: 'Brand-New-1!' }
        ]) {
          assert.strictEqual((await setUp(token, body)).status, 400, JSON.stringify(body));
        }
        assert.strictEqual(await holds(id, 'pwd_root', OPENING), true);
        assert.strictEqual((await setUp(token, { remove: ['pwd_root', 'pwd_nuclear'] })).status, 200);
        const now = await row(id);
        assert.deepStrictEqual([now.password_hash_root, now.password_hash_nuclear_wipe], [null, null]);
        assert.strictEqual(await holds(id, 'pwd_stealth', DURESS), true);
        assert.strictEqual((await signIn(id, OWN)).status, 200);
        assert.strictEqual((await signIn(id, OPENING)).status, 401);
      });

      it('a new opening password from an ordinary session opens nothing, one from an opened session what was open', async () => {
        const org = 'org-duress-places';
        await addOrg(org);
        const [first, second] = ['usr-dp-place-1', 'usr-dp-place-2'];
        const tokens = [
          await person(first, { pwd_root: OPENING }, org, 'owner'),
          await person(second, { pwd_root: OPENING }, org, 'owner')
        ];
        await addCompartment('cmp-dp-place', org, true);
        const { hidden_place: place } = await row(first);
        const { hidden_place: beside } = await row(second);
        await pool.query("INSERT INTO hidden_openings (compartment_id, place) VALUES ('cmp-dp-place', $1)", [place]);
        await pool.query(
          "UPDATE users SET hidden_place_since = '2026-01-02 03:04:05.678901+00' WHERE hidden_place = $1",
          [place]
        );
        const { hidden_place_since: since } = await row(first);
        const exact = async (id) =>
          (await pool.query('SELECT hidden_place_since::text AS since FROM users WHERE id = $1', [id])).rows[0].since;
        const before = await exact(first);

        const opened = (await unlock(tokens[0])).body.token;
        assert.strictEqual(await access(opened), place);
        assert.strictEqual((await setUp(opened, { pwd_root: 'Brand-New-1!' })).status, 200);
        const kept = await row(first);
        assert.deepStrictEqual([kept.hidden_place, kept.hidden_place_since], [place, since]);
        assert.strictEqual(await exact(first), before, 'to the last digit');
        assert.strictEqual(await access(opened), 'standard', 'the change closes it');
        const again = await unlock(opened, 'Brand-New-1!');
        assert.strictEqual(await access(again.body.token), place, 'and the new password opens the same');

        // The other has a place too, where nothing is open: theirs, and never the one of the first.
        const other = (await unlock(tokens[1])).body.token;
        assert.strictEqual((await setUp(other, { pwd_root: 'Brand-New-1!' })).status, 200);
        assert.strictEqual((await row(second)).hidden_place, beside);
        assert.strictEqual((await row(first)).hidden_place, place);

        const { token: ordinary } = (await signIn(first, OWN)).body;
        const answer = await setUp(ordinary, { pwd_root: 'Brand-New-2!' });
        assert.deepStrictEqual([answer.status, answer.body], [200, { success: true }]);
        const fresh = (await row(first)).hidden_place;
        assert.ok(fresh && fresh !== place && fresh !== beside);
        assert.strictEqual(await access(ordinary), 'standard');
        assert.strictEqual(
          await count('SELECT count(*) AS n FROM hidden_openings WHERE place = $1', [fresh]),
          0,
          'a new place opens nothing'
        );
        assert.strictEqual(await count("SELECT count(*) AS n FROM compartments WHERE id = 'cmp-dp-place'", []), 1);
      });

      it('an opened session is an ordinary one once its opening password is gone, also when another is set', async () => {
        const id = 'usr-dp-gone';
        const { token } = (await unlock(await person(id, { pwd_root: OPENING }))).body;
        assert.strictEqual((await setUp(token, { remove: ['pwd_root'] })).status, 200);
        assert.strictEqual(await access(token), 'standard');
        assert.strictEqual((await setUp(token, { pwd_root: 'Brand-New-1!' })).status, 200);
        assert.ok((await row(id)).hidden_place);
        assert.strictEqual(await access(token), 'standard');
      });

      it('confirmed with the duress password, the hidden groups end and the password goes on as the ordinary one', async () => {
        const org = 'org-duress-confirm';
        await addOrg(org);
        let n = 0;
        // What the caller confirmed with before, and what they can sign in and confirm with afterwards.
        for (const [body, works, wrong] of [
          [{ pwd_root: 'Brand-New-1!' }, DURESS, 'never-Typed-1!'],
          [{ pwd_standard: 'Brand-New-1!' }, 'Brand-New-1!', DURESS],
          [{ pwd_stealth: 'Brand-New-1!' }, DURESS, OWN],
          [{ remove: ['pwd_stealth'] }, DURESS, OWN]
        ]) {
          n += 1;
          const id = `usr-dp-confirm-${n}`;
          await person(id, { pwd_stealth: DURESS }, org, 'owner');
          const { token } = (await signIn(id, DURESS)).body;
          await addCompartment(`cmp-dp-confirm-${n}`, org, true);
          const answer = await setUp(token, body, DURESS);
          assert.deepStrictEqual([answer.status, answer.body], [200, { success: true }], JSON.stringify(body));
          assert.strictEqual(
            await count('SELECT count(*) AS n FROM compartments WHERE organization_id = $1 AND is_hidden', [org]),
            0
          );
          for (const [field, value] of Object.entries(body)) {
            if (field !== 'remove') assert.strictEqual(await holds(id, field, value), true);
          }
          assert.strictEqual((await signIn(id, works)).status, 200, JSON.stringify(body));
          assert.strictEqual((await signIn(id, wrong)).status, 401, JSON.stringify(body));
          assert.strictEqual((await setUp(token, { pwd_nuclear: 'Brand-New-9!' }, works)).status, 200);
        }
      });

      it('refuses the password that confirmed it as a hidden one, whichever it was', async () => {
        const id = 'usr-dp-again';
        await person(id, { pwd_stealth: DURESS });
        for (const current of [OWN, DURESS]) {
          const { token } = (await signIn(id, current)).body;
          for (const body of [{ pwd_root: current }, { pwd_root: current, pwd_stealth: 'Brand-New-1!' }]) {
            const answer = await setUp(token, body, current);
            assert.deepStrictEqual(
              [answer.status, answer.body],
              [400, { error: 'Each password must be different' }],
              JSON.stringify(body)
            );
          }
        }
      });
    });

    it('compares as often when somebody tries to open the hidden groups, whatever is stored', async () => {
      const token = await addUser('usr-dp-unlock', orgA, 'member');
      const real = bcrypt.compare;
      const counts = [];
      for (const column of [null, 'password_hash_root', 'password_hash_stealth_wipe']) {
        if (column) {
          await pool.query(`UPDATE users SET ${column} = $1 WHERE id = 'usr-dp-unlock'`, [
            await bcrypt.hash(column, 4)
          ]);
        }
        let n = 0;
        bcrypt.compare = (...args) => {
          n += 1;
          return real(...args);
        };
        try {
          const res = await request(app)
            .post('/api/compartments/unlock')
            .set('Authorization', `Bearer ${token}`)
            .send({ password: 'not-the-password' });
          assert.strictEqual(res.status, 401);
        } finally {
          bcrypt.compare = real;
        }
        counts.push(n);
      }
      assert.deepStrictEqual(counts, [2, 2, 2]);
    });
  });

  describe('nuclear wipe', () => {
    it('destroys only the account that holds the password, never another organisation', async () => {
      const attacker = await addUser('usr-nuke-member', orgA, 'member');
      await addNode('node-nuke-own', 'usr-nuke-member', orgA, { keySeed: 1 });

      // Bystanders: a colleague in the same organisation and a whole other tenant.
      await addUser('usr-nuke-colleague', orgA, 'owner');
      await addNode('node-nuke-colleague', 'usr-nuke-colleague', orgA, { keySeed: 2 });
      await addUser('usr-nuke-other-tenant', orgB, 'owner');
      await addNode('node-nuke-other-tenant', 'usr-nuke-other-tenant', orgB, { keySeed: 3 });

      const usersBefore = await count('SELECT count(*) AS n FROM users', []);

      const setup = await request(app)
        .post('/api/auth/setup-passwords')
        .set('Authorization', `Bearer ${attacker}`)
        .send({ current_password: 'Standard-Pass-1!', pwd_nuclear: 'Nuclear-Pass-1!' });
      assert.strictEqual(setup.status, 200);

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-nuke-member', password: 'Nuclear-Pass-1!' });

      // The duress sign-in still looks like a failed one.
      assert.strictEqual(login.status, 401);
      assert.strictEqual(login.body.token, undefined);

      // Nobody else lost anything.
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-nuke-other-tenant']), 1);
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-nuke-colleague']), 1);
      assert.strictEqual(await count('SELECT count(*) AS n FROM users', []), usersBefore - 1);
      assert.strictEqual(await count('SELECT count(*) AS n FROM organizations WHERE id = $1', [orgB]), 1);

      // The holder's own account and devices are gone ...
      assert.strictEqual(await count('SELECT count(*) AS n FROM users WHERE id = $1', ['usr-nuke-member']), 0);
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-nuke-own']), 0);

      // ... and their key is revoked, so peers drop the tunnel rather than keep it.
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM revoked_keys WHERE node_id = $1', ['node-nuke-own']),
        1,
        'the destroyed device must be revoked on the data plane'
      );
    });

    it('does nothing for a suspended account', async () => {
      await addUser('usr-nuke-suspended', orgA, 'member');
      await pool.query(`UPDATE users SET password_hash_nuclear_wipe = $1, status = 'suspended' WHERE id = $2`, [
        await bcrypt.hash('Nuclear-Pass-2!', 4),
        'usr-nuke-suspended'
      ]);
      await addNode('node-nuke-suspended', 'usr-nuke-suspended', orgA, { keySeed: 4 });

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-nuke-suspended', password: 'Nuclear-Pass-2!' });

      assert.strictEqual(login.status, 403);
      assert.strictEqual(await count('SELECT count(*) AS n FROM users WHERE id = $1', ['usr-nuke-suspended']), 1);
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-nuke-suspended']), 1);
    });

    it('is not honoured where the organisation has the deniability module switched off', async () => {
      await addUser('usr-nuke-regulated', orgRegulated, 'owner');
      await pool.query(`UPDATE users SET password_hash_nuclear_wipe = $1 WHERE id = $2`, [
        await bcrypt.hash('Nuclear-Pass-3!', 4),
        'usr-nuke-regulated'
      ]);
      await addNode('node-nuke-regulated', 'usr-nuke-regulated', orgRegulated, { keySeed: 5 });

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-nuke-regulated', password: 'Nuclear-Pass-3!' });

      assert.strictEqual(login.status, 401);
      assert.strictEqual(await count('SELECT count(*) AS n FROM users WHERE id = $1', ['usr-nuke-regulated']), 1);
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-nuke-regulated']), 1);
    });
  });

  describe('stealth wipe', () => {
    before(async () => {
      await addCompartment('cmp-stealth-a-hidden', orgA, true);
      await addCompartment('cmp-stealth-a-visible', orgA, false);
      await addCompartment('cmp-stealth-b-hidden', orgB, true);
      await addUser('usr-stealth-b-owner', orgB, 'owner');
      await addNode('node-stealth-b-ghost', 'usr-stealth-b-owner', orgB, {
        compartmentId: 'cmp-stealth-b-hidden',
        keySeed: 6
      });
    });

    async function withStealthPassword(id, orgRole, password) {
      await addUser(id, orgA, orgRole);
      await pool.query('UPDATE users SET password_hash_stealth_wipe = $1 WHERE id = $2', [
        await bcrypt.hash(password, 4),
        id
      ]);
    }

    it('a plain member cannot wipe hidden compartments, not even in their own organisation', async () => {
      await withStealthPassword('usr-stealth-member', 'member', 'Stealth-Pass-1!');

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-stealth-member', password: 'Stealth-Pass-1!' });
      assert.strictEqual(login.status, 200, 'the decoy session still opens');

      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-a-hidden']),
        1
      );
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-b-hidden']),
        1
      );
    });

    it('an owner wipes the hidden compartments of their own organisation only', async () => {
      await withStealthPassword('usr-stealth-owner', 'owner', 'Stealth-Pass-2!');
      await addNode('node-stealth-a-ghost', 'usr-stealth-owner', orgA, {
        compartmentId: 'cmp-stealth-a-hidden',
        keySeed: 7
      });

      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: 'usr-stealth-owner', password: 'Stealth-Pass-2!' });
      assert.strictEqual(login.status, 200);
      assert.strictEqual(login.body.user.compartment_access, 'standard');

      // Own organisation: hidden compartment and its device are gone, key revoked.
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-a-hidden']),
        0
      );
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-stealth-a-ghost']), 0);
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM revoked_keys WHERE node_id = $1', ['node-stealth-a-ghost']),
        1
      );
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-a-visible']),
        1
      );

      // Another tenant's ghost vault is untouched.
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-b-hidden']),
        1
      );
      assert.strictEqual(await count('SELECT count(*) AS n FROM nodes WHERE id = $1', ['node-stealth-b-ghost']), 1);
    });

    it('the vault unlock path is scoped the same way', async () => {
      await addCompartment('cmp-stealth-a-hidden-2', orgA, true);
      await withStealthPassword('usr-stealth-unlock', 'admin', 'Stealth-Pass-3!');
      const token = await issueConsoleTestToken({
        sub: 'usr-stealth-unlock',
        id: 'usr-stealth-unlock',
        username: 'usr-stealth-unlock',
        role: 'user',
        organization_id: orgA
      });

      const res = await request(app)
        .post('/api/compartments/unlock')
        .set('Authorization', `Bearer ${token}`)
        .send({ password: 'Stealth-Pass-3!' });

      assert.strictEqual(res.status, 401);
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-a-hidden-2']),
        0
      );
      assert.strictEqual(
        await count('SELECT count(*) AS n FROM compartments WHERE id = $1', ['cmp-stealth-b-hidden']),
        1
      );
    });
  });

  describe('registration', () => {
    it('cannot grant itself the platform super-admin role', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ username: 'usr-self-promoted', password: 'Register-Pass-1!', role: 'super-admin' });

      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.user.role, 'user');
      const row = await pool.query('SELECT role FROM users WHERE username = $1', ['usr-self-promoted']);
      assert.strictEqual(row.rows[0].role, 'user');
    });
  });
});
