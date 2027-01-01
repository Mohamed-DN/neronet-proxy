const assert = require('node:assert/strict');
const request = require('supertest');
const { AuditChainService } = require('../../services/AuditChainService');

/**
 * What the server's own check of the chain says, in full, of all of it or of a part. The route is asked each time too: it
 * tells every session the short form for the whole chain, whatever part is asked for.
 */
async function verifyLedger(app, token, range = {}) {
  const response = await request(app).get('/api/audit/verify').query(range).auth(token, { type: 'bearer' });
  assert.equal(response.status, 200);
  const { valid, reason, integrity_profile } = await AuditChainService.verifyChain();
  const short = JSON.parse(JSON.stringify({ valid, reason, integrity_profile }));
  assert.deepEqual(response.body.verification, short);
  return AuditChainService.verifyChain({ fromSequence: range.from ?? 1, toSequence: range.to ?? null });
}

module.exports = { verifyLedger };
