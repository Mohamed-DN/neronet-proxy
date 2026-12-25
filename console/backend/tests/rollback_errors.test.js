// A transaction on a connection that died reports what went wrong first, not the ROLLBACK that could
// not be sent any more.
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const { setupTestDatabase } = require('./helpers/db');
const AppAuthService = require('../services/AppAuthService');
const EnrollmentService = require('../services/EnrollmentService');
const NativeTelemetry = require('../services/NativeTelemetry');
const PreAuthKeyService = require('../services/PreAuthKeyService');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');

const lost = () => new Error('the first cause');

describe('A failed ROLLBACK does not hide the error', () => {
  let dbHelper;

  before(async () => {
    dbHelper = await setupTestDatabase();
    const real = dbHelper.pool.connect.bind(dbHelper.pool);
    // pool.query() connects with a callback and keeps the real connection.
    mock.method(dbHelper.pool, 'connect', (callback) =>
      callback
        ? real(callback)
        : Promise.resolve({
            query: async (sql) => {
              if (sql === 'BEGIN') return { rows: [] };
              if (sql === 'ROLLBACK') throw new Error('the connection is gone');
              throw lost();
            },
            release() {}
          })
    );
  });

  after(async () => {
    mock.restoreAll();
    if (dbHelper) await dbHelper.cleanup();
  });

  const cases = {
    'an app sign-in poll': () => AppAuthService.pollSignIn({ device_code: 'a'.repeat(64) }, { ip: '127.0.0.1' }),
    'an enrollment': () =>
      EnrollmentService.transaction(async () => {
        throw lost();
      }),
    'a governance change': () => CryptoShreddingService.releaseLegalHold('hold-none', 'usr-none'),
    'native telemetry': () =>
      NativeTelemetry.record('node-none', 'cred-none', {
        version: 1,
        source: 'wireguard-device',
        traffic_available: false,
        session_id: '00000000-0000-4000-8000-000000000000',
        sequence: '1',
        counter_epoch: '1',
        memory_runtime_sys_bytes: '1'
      })
  };

  for (const [what, run] of Object.entries(cases)) {
    it(`in ${what}`, async () => {
      await assert.rejects(run(), /the first cause/);
    });
  }

  it('in a pre-auth key, which answers instead of throwing', async () => {
    const res = await PreAuthKeyService.validateAndConsumePreAuthKey('some-secret');
    assert.strictEqual(res.status, 500);
  });
});
