'use strict';

/**
 * A checked-out client whose connection dies emits 'error' on itself, not on the pool. With no
 * listener Node throws it and the whole console stops: a windows-app run (46609784416) lost its
 * backend when PostgreSQL dropped every connection ("Unhandled 'error' event ... Connection
 * terminated unexpectedly"). Every client the pool makes must carry a listener.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { setupTestDatabase } = require('./helpers/db');

describe('PostgreSQL clients', () => {
  let db;
  before(async () => {
    db = await setupTestDatabase();
  });
  after(async () => {
    if (db && db.cleanup) await db.cleanup();
  });

  it('a checked-out client that loses its connection does not take the process down', async () => {
    const { getPgPool } = require('../db/index');
    const client = await getPgPool().connect();
    try {
      assert.ok(client.listenerCount('error') > 0, 'a client of the pool has no error listener');
      // What pg does when the socket closes under an idle checked-out client.
      assert.doesNotThrow(() => client.emit('error', new Error('Connection terminated unexpectedly')));
    } finally {
      client.release(true);
    }
  });
});
