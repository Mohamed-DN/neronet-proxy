const config = require('../../config/env');
const { issueConsoleTestToken } = require('./consoleSession');
/**
 * Exercises the limiters on the secret-verifying endpoints and prints the result as
 * JSON.
 *
 * Out of process for the same reason as rateLimitProbe.js: the limiter reads its
 * disable switch once, at module load, and the suite runs with that switch on so the
 * auth fuzzing tests can hammer the endpoints. The switch is deliberately not
 * runtime-mutable.
 *
 * Nothing here reaches Valkey: the probe never calls initValkey, so the limiter
 * takes its in-process path. That is the cache-outage case the endpoints have to
 * survive, and the scenarios report which path they took.
 *
 * Usage: node tests/helpers/secretEndpointProbe.js <scenario>
 */

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const request = require('supertest');

const scenarioName = process.argv[2] || 'unknown';
const { setupTestDatabase } = require('./db');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./longStanding');
const { getValkeyClient } = require('../../db/valkey');
const { createApp } = require('../../server');

let dbHelper;

async function freshApp() {
  if (dbHelper) await dbHelper.cleanup();
  dbHelper = await setupTestDatabase();
  return createApp();
}

async function cleanUp() {
  if (dbHelper) {
    await dbHelper.cleanup();
    dbHelper = null;
  }
}

/** Which side of the limiter served this run, so a result cannot be misread. */
function counterBacking() {
  return getValkeyClient() ? 'valkey' : 'in-process';
}

async function anAccount() {
  const res = await dbHelper.pool.query("SELECT id, username, role FROM users WHERE role = 'super-admin' LIMIT 1");
  const row = res.rows[0];
  await dbHelper.pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [OWN_PASSWORD_HASH, row.id]);
  return {
    user: row,
    token: await issueConsoleTestToken(
      { id: row.id, username: row.username, role: row.role },
      { expiresIn: config.JWT_EXPIRES_IN || '15m' }
    )
  };
}

const scenarios = {
  /** Whatever asks an administrator for their own password shares one budget; the check-in has another. */
  async platformSwitch() {
    const app = await freshApp();
    const { user, token } = await anAccount();
    const post = (route, body, as = token) =>
      request(app).post(`/api/${route}`).set('Authorization', `Bearer ${as}`).send(body);
    const guess = { password: 'a wrong guess', confirmation_phrase: 'DESTROY EVERYTHING PERMANENTLY' };
    const account = { username: 'second', role: 'super-admin', password: 'chosen-by-me', current_password: 'a guess' };
    const hidden = { pwd_root: 'chosen-by-me', current_password: 'a guess' };
    const guesses = [];
    for (const [route, body] of [
      ['nuke/owner-dms/setup', guess],
      ['nuke/owner-dms/trigger', guess],
      ['users', account],
      ['auth/setup-passwords', hidden],
      ['nuke/owner-dms/setup', guess],
      ['auth/setup-passwords', hidden],
      ['nuke/owner-dms/setup', guess],
      ['nuke/owner-dms/trigger', guess]
    ]) {
      guesses.push((await post(route, body)).status);
    }
    const checkIns = [];
    await dbHelper.pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
       VALUES ('dms-owner-master', $1, 'owner_global', 'x', 86400, NOW() + INTERVAL '1 day')`,
      [user.id]
    );
    for (let i = 0; i < 6; i++)
      checkIns.push((await post('nuke/owner-dms/heartbeat', { passphrase: 'a guess' })).status);
    const other = (await anAccount()).token;
    const otherSession = (await post('nuke/owner-dms/heartbeat', { passphrase: 'a guess' }, other)).status;
    return { guesses, checkIns, otherSession };
  },

  /**
   * Five unlock attempts are allowed in the window and the sixth is refused, even
   * though every one of them carries the correct passphrase. The seventh arrives
   * from a different address: the budget belongs to the account, not the address.
   */
  async dmsUnlock() {
    const app = await freshApp();
    const { token } = await anAccount();
    const passphrase = crypto.randomBytes(16).toString('hex');

    const setup = await request(app)
      .post('/api/nuke/personal-dms/setup')
      .set('Authorization', `Bearer ${token}`)
      .send({ passphrase, heartbeat_interval_seconds: 3600, current_password: OWN_PASSWORD });

    const codes = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .post('/api/nuke/personal-dms/unlock')
        .set('Authorization', `Bearer ${token}`)
        .send({ passphrase });
      codes.push(res.status);
    }

    const fromAnotherAddress = await request(app)
      .post('/api/nuke/personal-dms/unlock')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', '198.51.100.23')
      .send({ passphrase });

    return {
      backing: counterBacking(),
      setupStatus: setup.status,
      codes,
      fromAnotherAddress: fromAnotherAddress.status
    };
  },

  /** The other two paths to the same verification share one budget. */
  async dmsUnlockAliases() {
    const app = await freshApp();
    const { token } = await anAccount();
    const passphrase = crypto.randomBytes(16).toString('hex');

    await request(app)
      .post('/api/nuke/personal-dms/setup')
      .set('Authorization', `Bearer ${token}`)
      .send({ passphrase, heartbeat_interval_seconds: 3600, current_password: OWN_PASSWORD });

    const paths = [
      '/api/nuke/personal-dms/unlock',
      '/api/nuke/personal-dms/access',
      '/api/nuke/personal-dms/auth',
      '/api/nuke/personal-dms/unlock',
      '/api/nuke/personal-dms/access',
      '/api/nuke/personal-dms/auth'
    ];

    const codes = [];
    for (const p of paths) {
      const res = await request(app).post(p).set('Authorization', `Bearer ${token}`).send({ passphrase });
      codes.push(res.status);
    }

    return { backing: counterBacking(), codes };
  },

  /** A second account is metered separately. */
  async dmsUnlockPerUser() {
    const app = await freshApp();
    const admin = await anAccount();

    const otherId = `usr-probe-${crypto.randomBytes(4).toString('hex')}`;
    await dbHelper.pool.query(
      "INSERT INTO users (id, username, email, password_hash, role) VALUES ($1, $2, $3, 'x', 'user')",
      [otherId, `probe-${otherId}`, `${otherId}@example.test`]
    );
    const otherToken = await issueConsoleTestToken(
      { id: otherId, username: `probe-${otherId}`, role: 'user' },
      { expiresIn: config.JWT_EXPIRES_IN || '15m' }
    );

    const passphrase = crypto.randomBytes(16).toString('hex');
    await request(app)
      .post('/api/nuke/personal-dms/setup')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ passphrase, heartbeat_interval_seconds: 3600, current_password: OWN_PASSWORD });

    const exhausted = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .post('/api/nuke/personal-dms/unlock')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ passphrase });
      exhausted.push(res.status);
    }

    const other = await request(app)
      .post('/api/nuke/personal-dms/unlock')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ passphrase: 'whatever' });

    return { backing: counterBacking(), exhausted, otherAccount: other.status };
  },

  /** Eight guesses at the hidden password, then none, from any address. */
  async vaultUnlock() {
    const app = await freshApp();
    const { token } = await anAccount();
    const codes = [];
    for (let i = 0; i < 9; i++) {
      const res = await request(app)
        .post('/api/compartments/unlock')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Forwarded-For', `198.51.100.${i + 1}`)
        .send({ password: `guess-${i}` });
      codes.push(res.status);
    }
    return { backing: counterBacking(), codes };
  },

  /** Five tries at another authenticator, then none. */
  async authenticatorSetup() {
    const app = await freshApp();
    const { user, token } = await anAccount();
    await dbHelper.pool.query(
      "UPDATE users SET totp_enabled = TRUE, totp_secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' WHERE id = $1",
      [user.id]
    );
    const codes = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .post('/api/auth/mfa/setup')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Forwarded-For', `198.51.100.${i + 1}`)
        .send({ username: `made-up-${i}`, current_password: OWN_PASSWORD, current_code: '000000' });
      codes.push(res.status);
    }
    return { codes };
  },

  /**
   * Ten gateway attempts for one domain from one address are allowed and the
   * eleventh is refused. The domain does not exist, which is the point: the limiter
   * has to meter attempts that fail, or it meters nothing an attacker does.
   */
  async gatewayAuth() {
    const app = await freshApp();

    const codes = [];
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/api/cloud-pc/custom-domains/probe.example.test/auth-gateway')
        .set('X-Forwarded-For', '203.0.113.9')
        .send({ otp_code: '123456' });
      codes.push(res.status);
    }

    return { backing: counterBacking(), codes };
  },

  /** A second domain, and a second address, each get their own budget. */
  async gatewayIsolation() {
    const app = await freshApp();

    const exhausted = [];
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/api/cloud-pc/custom-domains/probe-a.example.test/auth-gateway')
        .set('X-Forwarded-For', '203.0.113.9')
        .send({ otp_code: '123456' });
      exhausted.push(res.status);
    }

    const otherDomain = await request(app)
      .post('/api/cloud-pc/custom-domains/probe-b.example.test/auth-gateway')
      .set('X-Forwarded-For', '203.0.113.9')
      .send({ otp_code: '123456' });

    const otherAddress = await request(app)
      .post('/api/cloud-pc/custom-domains/probe-a.example.test/auth-gateway')
      .set('X-Forwarded-For', '198.51.100.44')
      .send({ otp_code: '123456' });

    return {
      backing: counterBacking(),
      exhausted: exhausted[exhausted.length - 1],
      otherDomain: otherDomain.status,
      otherAddress: otherAddress.status
    };
  },

  /**
   * One domain, one hundred attempts spread over ten addresses, is inside the
   * per-domain budget; the hundred and first is not. The per-address limiter would
   * not catch this on its own.
   */
  async gatewayPerDomain() {
    const app = await freshApp();

    let lastAllowed = null;
    let refused = null;

    for (let attempt = 0; attempt < 101; attempt++) {
      // A fresh address every ten attempts keeps the per-address budget (10) intact
      // while the per-domain budget (100) fills up.
      const address = `203.0.113.${100 + Math.floor(attempt / 10)}`;
      const res = await request(app)
        .post('/api/cloud-pc/custom-domains/probe-flood.example.test/auth-gateway')
        .set('X-Forwarded-For', address)
        .send({ otp_code: '123456' });

      if (attempt === 99) lastAllowed = res.status;
      if (attempt === 100) refused = res.status;
    }

    return { backing: counterBacking(), lastAllowed, refused };
  }
};

async function main() {
  const scenario = scenarios[scenarioName];

  if (!scenario) {
    console.error(`unknown scenario: ${scenarioName}`);
    process.exit(2);
  }

  try {
    // Prefixed because the application logs to stdout too: migrations, the seed and
    // the database shutdown all print after this line.
    console.log(`PROBE_RESULT ${JSON.stringify(await scenario())}`);
  } finally {
    await cleanUp();
  }

  process.exit(0);
}

main().catch(async (err) => {
  console.error(err.stack || String(err));
  await cleanUp();
  process.exit(1);
});
