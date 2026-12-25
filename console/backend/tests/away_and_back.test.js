// What happens while PostgreSQL or Valkey is away, and when it is back.
process.env.SOVEREIGN_ENDPOINT_DEBOUNCE_SECONDS = '1';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { setTimeout: wait } = require('node:timers/promises');
const dbConfig = require('../config/database');

// A door in front of Valkey that the test can shut, so that Valkey itself serves the other tests on.
const real = new URL(dbConfig.valkey.url);
const open = new Set();
const door = net.createServer((near) => {
  const far = net.connect(Number(real.port || 6379), real.hostname);
  for (const [a, b] of [
    [near, far],
    [far, near]
  ]) {
    open.add(a);
    a.pipe(b);
    a.on('error', () => {});
    a.on('close', () => {
      open.delete(a);
      b.destroy();
    });
  }
});
const listen = (port) => new Promise((resolve) => door.listen(port, '127.0.0.1', resolve));
const shut = () => {
  const closed = new Promise((resolve) => door.close(resolve));
  for (const socket of open) socket.destroy();
  return closed;
};
const until = async (what, holds, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await holds()); await wait(25)) assert.ok(Date.now() < end, what);
};

describe('PostgreSQL and Valkey away and back', () => {
  let db;
  let pool;
  let valkey;
  let HeartbeatBuffer;
  let port;

  before(async () => {
    db = await require('./helpers/db').setupTestDatabase();
    pool = db.pool;
    await listen(0);
    port = door.address().port;
    const through = new URL(real);
    through.hostname = '127.0.0.1';
    through.port = port;
    dbConfig.valkey.url = through.href;
    dbConfig.valkey.host = '127.0.0.1';
    dbConfig.valkey.port = port;
    valkey = require('../db/valkey');
    valkey.closeValkey();
    valkey.initValkey();
    HeartbeatBuffer = require('../services/HeartbeatBuffer');
    await until('connected', () => valkey.getValkeyClient());
    await pool.query(
      "INSERT INTO users (id, username, email, password_hash, role) VALUES ('usr-away', 'away', 'away', 'x', 'user')"
    );
    for (const n of ['a', 'b']) {
      await pool.query(
        `INSERT INTO nodes (id, name, public_key, overlay_ipv4, overlay_ipv6, user_id)
         VALUES ($1, $1, $1, $2, $3, 'usr-away')`,
        [`node-away-${n}`, `100.64.77.${n === 'a' ? 1 : 2}`, `fd00:77::${n === 'a' ? 1 : 2}`]
      );
    }
  });

  after(async () => {
    valkey.closeValkey();
    await shut().catch(() => {});
    await db.cleanup();
  });

  const row = async (n) => (await pool.query('SELECT * FROM nodes WHERE id = $1', [`node-away-${n}`])).rows[0];
  const beat = (n, more = {}) => HeartbeatBuffer.record(`node-away-${n}`, { txBytes: 100, rxBytes: 10, ...more });

  it('goes back to Valkey after more than a moment without it', async () => {
    await shut();
    await until('noticed', () => !valkey.getValkeyClient());
    await wait(1500);
    await listen(port);
    await until('back', () => valkey.getValkeyClient());
    const said = [];
    valkey.subscribeTopologyEvents((event) => said.push(event));
    await until('told', async () => {
      await valkey.publishTopologyEvent({ type: 'hello' });
      return said.length > 0;
    });
  });

  it('loses no bytes of a beat that comes while the ones before it are written', async () => {
    const start = Number((await row('a')).tx_bytes);
    assert.ok(await beat('a'));
    const connect = pool.connect;
    let came = false;
    pool.connect = async (...args) => {
      if (!came) {
        came = true;
        await beat('a');
      }
      return connect.apply(pool, args);
    };
    try {
      await Promise.all([HeartbeatBuffer.flush(), HeartbeatBuffer.flush()]);
    } finally {
      pool.connect = connect;
    }
    await HeartbeatBuffer.flush();
    assert.strictEqual(Number((await row('a')).tx_bytes), start + 200);
    assert.strictEqual((await HeartbeatBuffer.readLive(['node-away-a'])).size, 0);
  });

  it('stores the beats of all others when one cannot be stored', async () => {
    const start = Number((await row('b')).tx_bytes);
    await beat('a', { posture: { os_name: 'Li\0nux' } });
    await beat('b');
    await HeartbeatBuffer.flush();
    assert.strictEqual(Number((await row('b')).tx_bytes), start + 100);
    assert.deepStrictEqual(await HeartbeatBuffer.flush(), { flushed: 0 });
  });

  it('goes on storing beats of a device whose counters are at their end', async () => {
    const end = '9223372036854775807';
    await pool.query(
      "UPDATE nodes SET tx_bytes = $1, rx_bytes = $1::bigint - 5, last_heartbeat = NULL WHERE id = 'node-away-a'",
      [end]
    );
    await beat('a');
    await HeartbeatBuffer.flush();
    const { tx_bytes, rx_bytes, last_heartbeat } = await row('a');
    assert.deepStrictEqual([tx_bytes, rx_bytes], [end, end]);
    assert.ok(last_heartbeat);
    await pool.query("UPDATE nodes SET tx_bytes = 0, rx_bytes = 0 WHERE id = 'node-away-a'");
  });

  it('announces new endpoints although the database was away at that moment', async () => {
    const NetmapService = require('../services/NetmapService');
    const at = (host) => [{ ip_address: host, port: 51820, protocol: 'udp' }];
    await NetmapService.recordEndpoints('node-away-a', at('192.0.2.1'));
    const version = await NetmapService.getVersion();
    assert.strictEqual((await NetmapService.recordEndpoints('node-away-a', at('192.0.2.2'))).bumped, false);
    const query = pool.query;
    let failed = 0;
    pool.query = (text, ...rest) => {
      if (!/UPDATE mesh_epochs/.test(String(text.text ?? text)) || failed > 0) return query.call(pool, text, ...rest);
      failed++;
      return Promise.reject(new Error('connection terminated'));
    };
    try {
      await until('refused once', () => failed === 1);
      await until('announced', async () => (await NetmapService.getVersion()) !== version);
    } finally {
      pool.query = query;
    }
  });

  it('announces them at once when the clock was set back', async () => {
    const NetmapService = require('../services/NetmapService');
    await pool.query("UPDATE nodes SET endpoints_bumped_at = NOW() + INTERVAL '1 hour' WHERE id = 'node-away-b'");
    const { bumped } = await NetmapService.recordEndpoints('node-away-b', [
      { ip_address: '192.0.2.9', port: 51820, protocol: 'udp' }
    ]);
    assert.strictEqual(bumped, true);
  });

  it('hands a connection test to the next poll when the gateway hung up meanwhile', async () => {
    const ProbeService = require('../services/ProbeService');
    await pool.query(
      `INSERT INTO probe_requests (id, device_id, gateway_id, organization_id, expires_at)
       VALUES ('prb-away', 'node-away-a', 'node-away-b', 'org-default', NOW() + INTERVAL '1 minute')`
    );
    assert.deepStrictEqual(await ProbeService.claim('node-away-b', { aborted: () => true }), []);
    assert.deepStrictEqual(await ProbeService.claim('node-away-b'), [
      { request_id: 'prb-away', peer_id: 'node-away-a' }
    ]);
  });

  it('cuts the sessions of a person although the database chose the first attempt as the victim of a deadlock', async () => {
    const { revokeUserSessions } = require('../services/ConsoleSessionService');
    const connect = pool.connect;
    let attempts = 0;
    pool.connect = async (...args) => {
      const client = await connect.apply(pool, args);
      if (attempts++ > 0) return client;
      const query = client.query;
      client.query = (text, ...rest) => {
        if (!/UPDATE users SET console_auth_epoch/.test(String(text))) return query.call(client, text, ...rest);
        client.query = query;
        return Promise.reject(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
      };
      return client;
    };
    try {
      await revokeUserSessions('usr-away');
    } finally {
      pool.connect = connect;
    }
    assert.strictEqual(attempts, 2);
  });

  it('does not keep the lock of the rules on a connection that could not give it back', async () => {
    const { withPolicyLock } = require('../services/AclPolicyGuard');
    const connect = pool.connect;
    pool.connect = async (...args) => {
      const client = await connect.apply(pool, args);
      const query = client.query;
      client.query = (text, ...rest) =>
        /pg_advisory_unlock/.test(String(text))
          ? Promise.reject(new Error('no answer'))
          : query.call(client, text, ...rest);
      return client;
    };
    try {
      assert.strictEqual(await withPolicyLock(() => 'changed'), 'changed');
    } finally {
      pool.connect = connect;
    }
    assert.strictEqual(await Promise.race([withPolicyLock(() => 'again'), wait(5000, 'stuck')]), 'again');
  });

  it('stops although the database does not answer the leader any more', { timeout: 20_000 }, async () => {
    const { DistributedLeaderService } = require('../services/DistributedLeaderService');
    const never = new Promise(() => {});
    let closed = false;
    const client = {
      query: async (text) => (/try_advisory_lock/.test(text) ? { rows: [{ acquired: true }] } : never),
      on() {},
      removeListener() {},
      end: async () => {
        closed = true;
      },
      release() {}
    };
    const leader = new DistributedLeaderService({ pool: { connect: async () => client } });
    await leader.start({ heartbeatIntervalMs: 20 });
    await until('leads', () => leader.isLeader);
    await wait(100);
    await leader.stop();
    assert.ok(closed);
  });
});
