#!/usr/bin/env node
// What the installer (cmd/neronet-server) does inside a server it has just started (ADR 0054): give the first account
// the name and password the person chose, and name the gateway for phones. One JSON object on standard input:
//   {"username": "...", "password": "...", "gateway": {"node_id": "...", "endpoint": "host:port"}}
// The guide also switches the ways out of strict networks with {"strict": true}, and asks with {"ways": true} when
// somebody last came in through them. {"exit": {node_id, on}} lets devices leave to the Internet through the server's
// own node: a node says so itself only when it enrols, and this one had enrolled before.
// {"signed": true} asks for the owner's signed list of devices, and who is not on it as they are now.
// The password comes this way so that it is in no file, no environment and no process list. It only works until
// somebody has signed in: after that the account belongs to its person, and the installer cannot change it.
const bcrypt = require('bcryptjs');
const { getPgPool, closeDatabase, databaseAnswers } = require('../db/index');
const DeviceAdmission = require('../services/DeviceAdmission');
const Gateways = require('../services/ProfileGatewayService');
const AclEngine = require('../services/AclEngine');
const SignedDeviceList = require('../services/SignedDeviceList');
const { EVERYTHING } = require('../services/HiddenGroups');
const AccessMethods = require('../services/AccessMethodService');
const { USERNAME_PATTERN } = require('../services/InvitationService');
const { passwordProblem } = require('../utils/passwordRule');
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
  if (passwordProblem(password, { minLength: 12 })) throw new Error('invalid password');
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

async function allowStrict(on) {
  if (typeof on !== 'boolean') throw new Error('strict must be true or false');
  // Off, a device made for AmneziaWG would find nobody: the method goes with the port. HTTPS is allowed from the start.
  const { wireguard_wss: wss } = await AccessMethods.getSettings(ORG);
  await AccessMethods.setSettings(ORG, { wireguard_wss: on || wss, amneziawg: on });
  await audit(
    'ACCESS_METHODS_UPDATED',
    'organization',
    ORG,
    `AmneziaWG is ${on ? 'on' : 'off'}, set in the guide of the server`
  );
  return on ? 'on' : 'off';
}

async function allowExit({ node_id: nodeId, on } = {}) {
  if (!nodeId || typeof on !== 'boolean') throw new Error('exit needs a node, and true or false');
  const { rows } = await getPgPool().query(
    `UPDATE nodes SET role = $1, updated_at = NOW()
      WHERE id = $2 AND device_kind = 'mesh' AND COALESCE(organization_id, '${ORG}') = '${ORG}'
      RETURNING id`,
    [on ? 'EXIT_BRIDGE' : 'CLIENT_ORIGIN', nodeId]
  );
  if (rows.length === 0) return 'waiting';
  await AclEngine.bumpNetmap(getPgPool());
  await audit(
    'NODE_SET_EXIT',
    'node',
    rows[0].id,
    `Node ${rows[0].id} is ${on ? 'now' : 'no longer'} an exit to the Internet`
  );
  return 'set';
}

async function lastThrough() {
  const { rows } = await getPgPool().query(
    `SELECT access_method, count(*)::int AS devices, max(last_handshake_at) AS last FROM nodes
      WHERE device_kind = 'profile' AND access_method IN ('amneziawg', 'wireguard-wss') GROUP BY access_method`
  );
  return Object.fromEntries(rows.map((r) => [r.access_method, { devices: r.devices, last: r.last }]));
}

async function signedList() {
  const { bundle, waiting } = await SignedDeviceList.exportFor(ORG, EVERYTHING);
  return { bundle, waiting: waiting ? [...waiting.new, ...waiting.changed, ...waiting.removed] : [] };
}

async function run(input) {
  const wanted = JSON.parse(input);
  const answer = {};
  if (wanted.username) answer.account = await nameAccount(wanted);
  if (wanted.gateway) answer.gateway = await nameGateway(wanted.gateway);
  if (wanted.strict !== undefined) answer.strict = await allowStrict(wanted.strict);
  if (wanted.exit !== undefined) answer.exit = await allowExit(wanted.exit);
  if (wanted.signed) answer.signed = await signedList();
  if (wanted.ways) answer.ways = await lastThrough();
  return answer;
}

if (require.main === module) {
  const asked = require('node:fs').readFileSync(0, 'utf8');
  databaseAnswers()
    .then(() => run(asked))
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
