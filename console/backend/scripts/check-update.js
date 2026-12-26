#!/usr/bin/env node
// Whether this version can work with the data it was given, asked by the installer (cmd/neronet-server) while the server
// is still closed (ADR 0078). First it reads: every migration is there, the secrets of every organisation open, and the
// network of its devices can be worked out. The database refuses every change meanwhile. Then it does to the copy what the
// open start will do to it, and asks the real app once how it is. The answer is one line with codes and counts, and never a
// name, a secret or what a program said.
//
// Asked only "migrated", it looks whether the migrations are through, and says so or that they are not. Both are good answers:
// of a command that fails, the installer reads nothing.
process.env.PGOPTIONS = '-c default_transaction_read_only=on';
const say = (result) =>
  process.stdout.write(`NERONET-CHECK ${JSON.stringify(result)}\n`, () => process.exit(result.failed ? 1 : 0));
for (const how of ['log', 'info', 'warn', 'error', 'debug']) console[how] = () => {};
process.on('uncaughtException', () => say({ failed: 'start' }));

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { getPgPool, closeDatabase, databaseAnswers } = require('../db/index');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const NetmapService = require('../services/NetmapService');
const Closed = require('../services/Closed');

/** How many migrations this version has, or null while one is still to come. */
async function migrated(pool) {
  const { rows } = await pool.query('SELECT name FROM _migrations');
  const applied = new Set(rows.map((r) => r.name));
  const known = fs.readdirSync(path.join(__dirname, '../db/migrations')).filter((f) => f.endsWith('.sql'));
  return applied.size === known.length && known.every((f) => applied.has(f)) ? known.length : null;
}

async function check() {
  const pool = getPgPool();
  const counts = { migrations: 0, organizations: 0, devices: 0 };
  const failed = (code) => ({ failed: code, ...counts });

  // Only ever on the copy that this file closes: what comes last writes.
  if (!Closed.isClosed()) return failed('open');

  await databaseAnswers();
  const migrations = await migrated(getPgPool());
  if (!migrations) return failed('migrations');
  counts.migrations = migrations;

  const { rows: organizations } = await pool.query(
    `SELECT o.id, k.encrypted_dek FROM organizations o
       LEFT JOIN organization_keys k ON k.organization_id = o.id AND k.status = 'active'
      WHERE o.destroyed_at IS NULL`
  );
  for (const { id, encrypted_dek: wrapped } of organizations) {
    let current = true;
    try {
      if (wrapped) ({ current } = CryptoShreddingService.unwrapDEK(wrapped, id));
    } catch {
      return failed('secrets');
    }
    counts.organizations++;
    // A key that has to be wrapped again would be, at the first use.
    if (!current) continue;
    const { rows: devices } = await pool.query(
      `SELECT DISTINCT ON (device_kind, is_default_profile_gateway) id FROM nodes
        WHERE COALESCE(organization_id, 'org-default') = $1 AND admission_hold IS NULL
        ORDER BY device_kind, is_default_profile_gateway, last_heartbeat DESC NULLS LAST`,
      [id]
    );
    for (const device of devices) {
      try {
        if (!(await NetmapService.buildNetmap(device.id))) return failed('netmap');
      } catch {
        return failed('netmap');
      }
      counts.devices++;
    }
  }
  await closeDatabase();
  delete process.env.PGOPTIONS;
  await databaseAnswers();
  try {
    if (!(await starts())) return failed('start');
  } catch {
    return failed('start');
  }
  return counts;
}

/** What the open start does as far as nobody outside could notice it, and one answer of the app, to this program alone. */
async function starts() {
  const { app, loadWorkers, prepareData } = require('../server');
  const { getDistributedLeaderService } = require('../services/DistributedLeaderService');
  const { collectOnce } = require('../services/MetricsCollector');
  const { initTopologyWebSocket, closeTopologyWebSocket } = require('../ws/topologyServer');
  const { initValkey, closeValkey } = require('../db/valkey');
  const { finishAuditWrites } = require('../utils/audit');
  initValkey();
  await prepareData();
  loadWorkers();
  await getDistributedLeaderService().start();
  if (!getDistributedLeaderService().isLeader) return false;
  await collectOnce();
  const server = http.createServer(app);
  initTopologyWebSocket(server);
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`, {
    signal: AbortSignal.timeout(20_000)
  });
  const { status } = await res.json();
  closeTopologyWebSocket();
  server.closeAllConnections();
  await getDistributedLeaderService().stop();
  await finishAuditWrites();
  closeValkey();
  return res.status === 200 && status === 'ok';
}

if (process.argv[2] === 'migrated')
  databaseAnswers()
    .then(() => migrated(getPgPool()))
    .catch(() => null)
    .then((migrations) => {
      if (migrations) return say({ migrations });
      process.stdout.write('NERONET-WAIT\n', () => process.exit(0));
    });
else
  check()
    .catch(() => ({ failed: 'database' }))
    .then(async (result) => {
      await closeDatabase();
      say(result);
    });
