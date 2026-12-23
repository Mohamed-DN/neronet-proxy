#!/usr/bin/env node
// What the installer (cmd/neronet-server) does inside a server it has just started (ADR 0054): give the first account
// the name and password the person chose, and name the gateway for phones. One JSON object on standard input:
//   {"username": "...", "password": "...", "gateway": {"node_id": "...", "endpoint": "host:port"}}
// The password comes this way so that it is in no file, no environment and no process list. It only works until
// somebody has signed in: after that the account belongs to its person, and the installer cannot change it.
const bcrypt = require('bcryptjs');
const { getPgPool, closeDatabase } = require('../db/index');
const DeviceAdmission = require('../services/DeviceAdmission');
const Gateways = require('../services/ProfileGatewayService');
const { USERNAME_PATTERN, MAX_PASSWORD_LENGTH } = require('../services/InvitationService');
const { logAuditEvent, settleAuditWrites } = require('../utils/audit');

const ORG = 'org-default';
const ACTOR = { id: null, username: 'installer' };

const audit = (eventType, targetType, targetId, message) =>
  logAuditEvent({
    eventType,
    organizationId: ORG,
    severity: 'warn',
    actorUsername: ACTOR.username,
    targetId,
    targetType,
    message,
    ipAddress: null
  });

async function nameAccount({ username, password }) {
  if (!USERNAME_PATTERN.test(username)) throw new Error('invalid username');
  if (typeof password !== 'string' || password.length < 12 || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error('invalid password');
  }
  const { rows } = await getPgPool().query(
    `UPDATE users SET username = $1, password_hash = $2, updated_at = NOW()
      WHERE id = 'usr-admin' AND role = 'super-admin' AND NOT totp_enabled
        AND NOT EXISTS (SELECT 1 FROM console_sessions WHERE user_id = 'usr-admin')
      RETURNING id`,
    [username, await bcrypt.hash(password, 10)]
  );
  if (rows.length === 0) return 'in_use';
  await audit('FIRST_ACCOUNT_SET', 'user', rows[0].id, `The first account is ${username}`);
  return 'set';
}

async function nameGateway({ node_id: nodeId, endpoint }) {
  if (!Gateways.validEndpoint(endpoint)) throw new Error('invalid gateway endpoint');
  const { rows } = await getPgPool().query(
    `SELECT id, admission_hold FROM nodes
      WHERE id = $1 AND COALESCE(organization_id, '${ORG}') = '${ORG}' AND device_kind = 'mesh'`,
    [nodeId]
  );
  if (rows.length === 0) return 'waiting'; // it has not enrolled yet
  if (rows[0].admission_hold) await DeviceAdmission.decide(nodeId, 'approve', ACTOR, null);
  await Gateways.assign(ORG, nodeId, endpoint);
  await audit('PROFILE_GATEWAY_SET', 'node', nodeId, `Node ${nodeId} serves profile devices at ${endpoint}`);
  return 'set';
}

async function run(input) {
  const wanted = JSON.parse(input);
  const answer = {};
  if (wanted.username) answer.account = await nameAccount(wanted);
  if (wanted.gateway) answer.gateway = await nameGateway(wanted.gateway);
  return answer;
}

if (require.main === module) {
  run(require('node:fs').readFileSync(0, 'utf8'))
    .then((answer) => console.log(`NERONET-SETUP ${JSON.stringify(answer)}`))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .then(async () => {
      await settleAuditWrites();
      await closeDatabase();
    });
}

module.exports = { run };
