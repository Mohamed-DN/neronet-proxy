// An organisation and its owner are made together, and two of one name made at once both get a slug.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { setupTestDatabase } = require('./helpers/db');
const OrgService = require('../services/OrgService');
const { settleAuditWrites } = require('../utils/audit');

describe('Creating an organisation', () => {
  let dbHelper;

  before(async () => {
    dbHelper = await setupTestDatabase();
  });

  after(async () => {
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  it('gives each of several made at once a slug of its own', async () => {
    const made = await Promise.all(
      Array.from({ length: 6 }, () => OrgService.createOrganization({ name: 'Twin Works' }))
    );
    assert.deepStrictEqual(made.map((o) => o.slug).sort(), [
      'twin-works',
      'twin-works-1',
      'twin-works-2',
      'twin-works-3',
      'twin-works-4',
      'twin-works-5'
    ]);
  });

  it('makes none when its owner cannot be added', async () => {
    await assert.rejects(OrgService.createOrganization({ name: 'Ownerless' }, { id: 'usr-none', username: 'none' }));
    const left = await dbHelper.pool.query("SELECT 1 FROM organizations WHERE name = 'Ownerless'");
    assert.strictEqual(left.rowCount, 0);
  });
});
