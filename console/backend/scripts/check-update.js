#!/usr/bin/env node
// Whether this version can work with the data it was given, asked by the installer (cmd/neronet-server) while the server
// is still closed (ADR 0078): every migration is there, the secrets of every organisation open, and the network of its
// devices can be worked out. Nothing is written: the database refuses it. The answer is one line with codes and counts,
// and never a name, a secret or what a program said.
process.env.PGOPTIONS = '-c default_transaction_read_only=on';

const fs = require('node:fs');
const path = require('node:path');
const { getPgPool, closeDatabase } = require('../db/index');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const NetmapService = require('../services/NetmapService');

async function check() {
  const pool = getPgPool();
  const counts = { migrations: 0, organizations: 0, devices: 0 };
  const failed = (code) => ({ failed: code, ...counts });

  const { rows: done } = await pool.query('SELECT name FROM _migrations');
  const applied = new Set(done.map((r) => r.name));
  const known = fs.readdirSync(path.join(__dirname, '../db/migrations')).filter((f) => f.endsWith('.sql'));
  if (applied.size !== known.length || !known.every((f) => applied.has(f))) return failed('migrations');
  counts.migrations = known.length;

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
  return counts;
}

check()
  .catch(() => ({ failed: 'database' }))
  .then(async (result) => {
    console.log(`NERONET-CHECK ${JSON.stringify(result)}`);
    await closeDatabase();
    process.exit(result.failed ? 1 : 0);
  });
