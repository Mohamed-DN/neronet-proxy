#!/usr/bin/env node
// Approve devices from the server itself, for an owner who cannot reach the console (ADR 0045):
//   docker compose exec backend node scripts/device-admission.js list
//   docker compose exec backend node scripts/device-admission.js approve <node id>
// It needs the server's own database access, which is the authority it relies on, and is audited like the console.
const { getPgPool, closeDatabase } = require('../db/index');
const DeviceAdmission = require('../services/DeviceAdmission');
const { settleAuditWrites } = require('../utils/audit');

const ACTOR = { id: null, username: 'server-command-line' };

async function run([command, nodeId], print = console.log) {
  if (command === 'list' && !nodeId) {
    const { rows } = await getPgPool().query(
      `SELECT id, name, organization_id, admission_hold, admission_changed_at, created_at
         FROM nodes WHERE admission_hold IS NOT NULL ORDER BY created_at`
    );
    if (rows.length === 0) print('No device is waiting.');
    for (const n of rows) {
      const since = (n.admission_changed_at || n.created_at).toISOString();
      print([n.id, n.admission_hold, since, n.organization_id, n.name].join('  '));
    }
    return 0;
  }
  if (command === 'approve' && nodeId) {
    await DeviceAdmission.decide(nodeId, 'approve', ACTOR, null);
    print(`${nodeId} is approved. It connects at its next heartbeat, within about 15 seconds.`);
    return 0;
  }
  print('Usage: device-admission.js list | approve <node id>');
  return 2;
}

if (require.main === module) {
  run(process.argv.slice(2))
    .catch((err) => {
      console.error(err.message);
      return 1;
    })
    .then(async (code) => {
      process.exitCode = code;
      await settleAuditWrites();
      await closeDatabase();
    });
}

module.exports = { run };
