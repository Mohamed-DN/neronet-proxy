/**
 * Go mesh data-plane bridge.
 *
 * Implements the wire contract the Go node speaks, defined by the typed structs in
 * pkg/control/server.go. The previous inline implementation in server.js invented its
 * own field names on both sides of both endpoints, which meant nothing crossed:
 *
 *   - It read `PublicKeyHex`; the node sends `public_key_hex`. Every registration
 *     stored a node with no public key, under the id `svrn-go-unknown-`.
 *   - It answered with `{NodeID, Status, SecretHex}`; the node decodes
 *     `RegisterResponse` (`assigned_node_id`, `overlay_ipv4`, ...). Every field came
 *     back as its zero value, which is why the node logged an empty Overlay VIP.
 *   - It read `NodeID` on heartbeat; the node sends `node_id`. The handler then hit
 *     `if (!NodeID) return res.json({Status: "ok"})` and discarded the heartbeat
 *     while answering 200, so neither side ever reported a problem.
 *   - It hardcoded `overlay_ipv6` to 'fd00::1' on a UNIQUE column, so the second node
 *     to register got a constraint violation and a 500. Only one Go node could ever
 *     exist.
 *
 * The net effect was 47 node rows against 7 telemetry rows, and a fleet that looked
 * registered without a single node holding an overlay address.
 */

const net = require('net');
const express = require('express');

const { getPgPool, databaseIsAway } = require('../db/index');
const { allocateNextVip, normalisePublicKeyHex, publicKeyForms } = require('../utils/crypto');
const { buildPostureDocument } = require('../utils/posture');
const HeartbeatBuffer = require('../services/HeartbeatBuffer');
const ClientTransport = require('../services/ClientTransport');
const HomeNetwork = require('../services/HomeNetwork');
const Links = require('../services/Links');
const DoorPages = require('../services/DoorPages');
const NameFilter = require('../services/NameFilter');
const SplitDns = require('../services/SplitDns');
const RouterPort = require('../services/RouterPort');
const ServerWatch = require('../services/ServerWatch');
const NameLists = require('../services/NameLists');
const DoorCertificates = require('../services/DoorCertificates');
const StorageAlerts = require('../services/StorageAlerts');
const ServiceCheck = require('../services/ServiceCheck');
const ConnectWake = require('../services/ConnectWake');
const DecoyService = require('../services/DecoyService');
const AclEngine = require('../services/AclEngine');
const { firstFreeName } = require('../utils/deviceName');
const RouteEngine = require('../services/RouteEngine');
const RevocationEngine = require('../services/RevocationEngine');
const NetmapService = require('../services/NetmapService');
const ControlPlaneKeyService = require('../services/ControlPlaneKeyService');
const PreAuthKeyService = require('../services/PreAuthKeyService');
const AppAuthService = require('../services/AppAuthService');
const NodeCredentialService = require('../services/NodeCredentialService');
const DeviceAdmission = require('../services/DeviceAdmission');
const KeyRotation = require('../services/KeyRotation');
const EnrollmentService = require('../services/EnrollmentService');
const NativeTelemetry = require('../services/NativeTelemetry');
const ProfileHandshake = require('../services/ProfileHandshake');
const PeerPaths = require('../services/PeerPaths');
const ChangeWatch = require('../services/ChangeWatch');
const ProbeService = require('../services/ProbeService');
const NodeLive = require('../services/NodeLive');
const NodeLocation = require('../services/NodeLocation');
const TransportPolicyService = require('../services/TransportPolicyService');
const { nameListLimiter } = require('../middleware/rateLimit');
const logger = require('../utils/logger');
const { logAuditEvent } = require('../utils/audit');
const { checkNodeAuth, checkEnrolmentToken } = require('../middleware/nodeAuth');
const { validateRequest, responseValidationInterceptor } = require('../middleware/contractValidator');

const router = express.Router();

// A deliberate client error (status < 500) carries a message written for the client; anything
// else answers a fixed text and the detail stays in the log.
function publicMessage(err) {
  return err.status && err.status < 500 ? err.message : 'Internal Server Error';
}

router.use(
  responseValidationInterceptor({
    '/challenge': 'ChallengeResponse',
    '/register': 'RegisterResponse',
    '/heartbeat': 'HeartbeatResponse',
    '/rotate-key': 'RotateKeyResponse',
    '/discover': 'DiscoverResponse',
    '/circuit': 'CircuitResponse',
    '/sync-acls': 'ACLSyncResponse',
    '/sync-routes': 'RouteSyncResponse',
    '/netmap': 'NetmapResponse',
    '/relay/admission': 'RelayAdmissionSnapshot'
  })
);

// The node derives its own id as pk_<first 8 bytes of the public key, hex>
// (control.GenerateNodeID). The control plane assigns the same value so that both
// sides agree on one identifier: the previous bridge minted `svrn-go-<...>` while the
// node kept calling itself `pk_<...>`, so even a correctly parsed heartbeat would have
// updated zero rows.
function deriveNodeId(publicKeyHex) {
  return `pk_${publicKeyHex.slice(0, 16).toLowerCase()}`;
}

/** Whether the row was made by /register: only that path gives an id derived from the key. */
const enrolledItself = (row) => row.id.startsWith('pk_') && (row.device_kind || 'mesh') === 'mesh';

/** A refused node's answer; a held device also gets the code of its hold. */
const authRefusal = (auth) => ({ error: auth.error, ...(auth.code ? { code: auth.code } : {}) });

// A refusal that also tells the node to leave the mesh at once (control.ErrExcluded).
const excluded = (message) => Object.assign(EnrollmentService.denied(403, message), { code: 'node_excluded' });

const PUBLIC_KEY_RE = /^[0-9a-f]{64}$/i;

/**
 * Resolve the account that owns bridge-enrolled nodes.
 *
 * nodes.user_id is a foreign key. The previous bridge hardcoded 'usr-admin-seed',
 * which exists on the staging PostgreSQL database and nowhere else -- on SQLite the
 * insert fails with an opaque FOREIGN KEY constraint error. Looking up the
 * super-admin works on any deployment; the env override is for installations that
 * want enrolled nodes attributed elsewhere.
 */
async function resolveOwnerId(client) {
  const configured = process.env.SOVEREIGN_GO_BRIDGE_OWNER_ID;

  if (configured) {
    const { rows } = await client.query('SELECT id FROM users WHERE id = $1', [configured]);
    if (rows.length > 0) {
      return rows[0].id;
    }
    logger.warn(
      `SOVEREIGN_GO_BRIDGE_OWNER_ID='${configured}' does not exist; falling back to the super-admin account.`
    );
  }

  const { rows: admins } = await client.query(
    "SELECT id FROM users WHERE role = 'super-admin' ORDER BY (status = 'active') DESC, created_at LIMIT 1"
  );

  if (admins.length === 0) {
    const err = new Error('no super-admin account exists to own enrolled nodes');
    err.status = 503;
    throw err;
  }

  return admins[0].id;
}

/**
 * Reject registrations that do not carry the shared enrolment token.
 *
 * This endpoint writes to the node table and hands out overlay addresses. It had no
 * authentication of any kind, so anyone able to reach the port could enrol nodes into
 * the mesh and exhaust the address pool.
 */
/** Run a query against the PostgreSQL database. */
async function runQuery(pgSql, pgParams = []) {
  const pool = getPgPool();
  const res = await pool.query(pgSql, pgParams);
  return res.rows;
}

// POST /v4/control/challenge
router.post('/challenge', validateRequest('ChallengeRequest'), async (req, res) => {
  try {
    const challenge = await ControlPlaneKeyService.createChallenge();
    return res.json({
      nonce: challenge.nonce,
      cp_public_key: challenge.cp_public_key,
      expires_at: challenge.expires_at
    });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Challenge generation failed: ${err.message}`);
    return res.status(err.status || 500).json({ error: publicMessage(err) });
  }
});

// POST /v4/control/register
// Normalize endpoints field: Go sends {} when empty (omitempty quirk), schema requires array
const normalizeRegisterBody = (req, _res, next) => {
  if (req.body && req.body.endpoints !== undefined && !Array.isArray(req.body.endpoints)) {
    req.body.endpoints = [];
  }
  next();
};

router.post('/register', normalizeRegisterBody, validateRequest('RegisterRequest'), async (req, res) => {
  try {
    const publicKeyHex = String(req.body.public_key_hex || '').trim();
    if (!PUBLIC_KEY_RE.test(publicKeyHex)) {
      // A registration without a usable public key has no stable identity. The old
      // handler substituted a random string here and stored the result anyway.
      return res.status(400).json({ error: 'public_key_hex must be 64 hex characters' });
    }

    // The id a new node gets. One that replaced its key keeps the id it was enrolled with (ADR 0046).
    let nodeId = deriveNodeId(publicKeyHex);
    // Proof of possession, for every registration. A public key is not a secret --
    // every peer receives it in its netmap -- so a registration that only named a key
    // let anyone holding the fleet token be issued the credential of a node they did
    // not control.
    const requestedRole = String(req.body.role || 'CLIENT_ORIGIN');
    const nonce = String(req.body.nonce || '').trim();
    const proof = String(req.body.proof || '').trim();
    const preauthKey = String(req.body.preauth_key || '').trim();

    if (!nonce || !proof) {
      return res
        .status(401)
        .json({ error: 'proof of possession required: request a nonce from /v4/control/challenge' });
    }
    if (!(await ControlPlaneKeyService.consumeChallenge(nonce))) {
      return res.status(401).json({ error: 'invalid or expired challenge nonce' });
    }
    if (!ControlPlaneKeyService.verifyProof(publicKeyHex, nonce, proof, requestedRole)) {
      return res.status(401).json({ error: 'invalid proof of possession' });
    }

    const result = await EnrollmentService.transaction(async (client, afterCommit) => {
      let ownerId = null;
      let organizationId = null;
      // The pre-auth key this registration consumed, if any.
      let consumedKey = null;
      let givenName = null;
      // Re-read only after the lifecycle barrier. A shred must see this entire
      // enrollment, or finish before any authorization or credential is consumed.
      const { rows: existing } = await client.query(
        'SELECT overlay_ipv4, overlay_ipv6, role, ip_class, country_code, latitude, longitude, user_id, organization_id, is_healthy, is_quarantined, id, admission_hold, key_expires_at, key_auto_renew, key_lifetime_days, profile_gateway_endpoint, device_kind FROM nodes WHERE public_key = ANY($1::text[]) FOR UPDATE',
        [publicKeyForms(publicKeyHex)]
      );
      if (await KeyRotation.retiredFrom(publicKeyHex, client)) {
        throw Object.assign(EnrollmentService.denied(403, 'this key was replaced by a newer one'), {
          code: 'key_rotated'
        });
      }
      if (existing.length > 0) {
        // Only a node that enrolled itself comes back with its key alone. The key of a device added in the console
        // is in a file somebody carries around, and was never admitted here.
        if (!enrolledItself(existing[0])) {
          throw EnrollmentService.denied(403, 'this key belongs to a device added in the console');
        }
        nodeId = existing[0].id;
      } else {
        // The id is 64 bits of the key: another key can be made to have it, and must not be taken for the node.
        const sameId = await client.query('SELECT 1 FROM nodes WHERE id = $1', [nodeId]);
        if (sameId.rowCount > 0) throw EnrollmentService.denied(409, 'this node id belongs to another key');
      }

      // A revoked key stays out. It used to register again and get a new credential. An app that is only
      // suspended is not on this list for good: it is told below to be approved again, which is a different
      // answer (the app keeps its keys on one and throws them away on the other).
      const refusedForGood = () => {
        const refusal = excluded('this key has been revoked');
        refusal.auditEvent = {
          eventType: 'node.revoked_key_register_refused',
          organizationId: existing[0]?.organization_id ?? null,
          severity: 'warn',
          targetId: nodeId,
          targetType: 'node',
          message: `Registration refused for ${nodeId}: its key is revoked`,
          ipAddress: req.ip
        };
        return refusal;
      };
      if (await AppAuthService.revokedForGood(publicKeyHex, client)) throw refusedForGood();
      // After that list has forgotten it, a removed device comes back only with an enrolment key made since.
      const removed = existing.length === 0 ? await RevocationEngine.removedAt(publicKeyHex, client) : null;

      // An app that was signed out or cut for reusing a token stays out after the 24 hour revoked-key
      // list has forgotten it: the app sessions remember which installation keys were revoked.
      if (await AppAuthService.keyWasRevoked(publicKeyHex, client)) {
        throw excluded('this key has been revoked');
      }
      // A node an app enrolled does not come back without a live app session: after a suspension the
      // person approves the app again, which gives it a new grant. The 24 hour list is not what decides.
      if (existing.length > 0 && (await AppAuthService.nodeNeedsSignIn(nodeId, client))) {
        throw excluded('this app must be approved again');
      }

      if (preauthKey) {
        const preauthResult = await PreAuthKeyService.validateAndConsumePreAuthKey(
          preauthKey,
          requestedRole,
          existing[0]?.user_id,
          client,
          publicKeyHex
        );
        // The key stays in the node's environment after the first enrolment, so a restart
        // presents it again. A spent or revoked key authorises nothing, and an enrolled node that has
        // proved its own key needs nothing: it comes back as if it had sent none.
        const comesBack = existing.length > 0 && preauthResult.spent === true;
        if (!preauthResult.ok && !comesBack) {
          throw EnrollmentService.denied(preauthResult.status || 401, preauthResult.error);
        }

        consumedKey = comesBack ? null : preauthResult.key;
        if (removed && !(consumedKey.created_at > removed)) throw refusedForGood();
        ownerId = comesBack ? existing[0].user_id || (await resolveOwnerId(client)) : preauthResult.key.owner_id;
        organizationId = comesBack ? null : preauthResult.key.organization_id || null;
        givenName = comesBack ? null : preauthResult.key.device_name || null;

        // Invariance: if node already exists, owner must match
        if (existing.length > 0 && existing[0].user_id && existing[0].user_id !== ownerId) {
          throw EnrollmentService.denied(403, 'pre-auth key owner does not match existing node owner');
        }
      } else if (existing.length > 0) {
        // A node that is already enrolled and has just proved it holds its key needs no
        // enrolment secret to come back: that is how it restarts after its single-use
        // pre-auth key has been spent. Owner and organisation stay as enrolled.
        ownerId = existing[0].user_id || (await resolveOwnerId(client));
      } else {
        // The token of the fleet never changes, so it says nothing about a device somebody removed.
        if (removed) throw refusedForGood();
        const auth = checkEnrolmentToken(req);
        if (!auth.ok) {
          throw EnrollmentService.denied(auth.status, auth.error);
        }
        ownerId = await resolveOwnerId(client);
      }

      const role = requestedRole;
      const capability = req.body.capability || {};
      // The country the operator set in the node's own configuration, or none. There is
      // no default: a node that states nothing is in an unknown place (ADR 0042), and a
      // value that is not a known ISO code is treated as not stated rather than stored.
      const statedCountry = capability.country_code;
      const countryCode = NodeLocation.parseCountry(statedCountry);
      if (statedCountry && !countryCode) {
        logger.warn(`[GO-BRIDGE] ${nodeId} declared a country code the console does not know; stored as unknown`);
      }
      // UNKNOWN, not RESIDENTIAL. Nothing classifies a node's uplink, and a node that
      // does not declare one is not evidence of a domestic line.
      const ipClass = String(capability.ip_class || 'UNKNOWN');
      const city = String(capability.city || '')
        .trim()
        .slice(0, 128);
      // City and coordinates are what the operator typed into the node's configuration.
      // Nothing verifies them, so they are stored as declared and reported as such.
      const declared = parseDeclaredCoordinates(capability);
      if (declared.error) {
        throw EnrollmentService.denied(400, declared.error);
      }
      const asn = Number.isFinite(capability.asn) ? capability.asn : 0;
      // Checked exactly as a heartbeat's are. The list used to be stored as received, so
      // a loopback or link-local address reached /v4/control/discover, which hands
      // stored endpoints to other nodes as they are.
      const offered = NetmapService.validateEndpoints(req.body.endpoints);
      if (offered.rejected.length > 0) {
        logger.warn(
          `[GO-BRIDGE] ${nodeId} registered with ${offered.rejected.length} unusable endpoint(s): ` +
            offered.rejected.map((r) => `${r.entry} (${r.reason})`).join(', ')
        );
      }

      // Re-registration must return the addresses the node already holds rather than
      // allocating new ones, otherwise every restart burns an address and orphans the
      // previous lease.
      let overlayIpv4;
      let overlayIpv6;

      if (existing.length > 0) {
        overlayIpv4 = existing[0].overlay_ipv4;
        overlayIpv6 = existing[0].overlay_ipv6;
      } else {
        const vip = await allocateNextVip(client);
        overlayIpv4 = vip.overlayIpv4;
        overlayIpv6 = vip.overlayIpv6;
      }

      // A new row gets the validated list in the shape the heartbeat stores. An enrolled
      // node's endpoints are written below, through the heartbeat's own intake.
      const endpointsJson = JSON.stringify(
        offered.endpoints.map((e) => ({
          ip_address: e.ip_address,
          port: e.port,
          protocol: e.protocol,
          is_stun_discovered: e.is_stun_discovered
        }))
      );

      // On conflict only is_healthy and updated_at are written.
      //
      // Registration is authenticated by one fleet-wide token and a public key is not
      // a secret, so re-registering somebody else's key used to rewrite that node's
      // role -- to EXIT_BRIDGE, which puts it on the exit path -- and its country,
      // which is what geofencing decides on. Until WP-103 makes a node prove
      // possession of its key, those three columns are set at first enrolment and
      // changed only through the authenticated console API.
      const mismatch =
        existing.length > 0 ? describeMismatch(existing[0], { role, ipClass, countryCode, declared }) : null;

      if (existing.length > 0) {
        const enrolledOrganization = existing[0].organization_id || 'org-default';
        if (preauthKey && organizationId && organizationId !== enrolledOrganization) {
          throw EnrollmentService.denied(403, 'pre-auth key organization does not match existing node organization');
        }
        organizationId = enrolledOrganization;
      } else if (!organizationId && ownerId) {
        const ownerRes = await client.query('SELECT organization_id FROM users WHERE id = $1', [ownerId]);
        organizationId = (ownerRes.rows[0] && ownerRes.rows[0].organization_id) || null;
      }
      organizationId = organizationId || 'org-default';
      const newDevice = existing.length === 0;
      const owner = await EnrollmentService.authorizeOwner(client, ownerId, organizationId, { newDevice });
      if (newDevice) await EnrollmentService.mayAddDevice(client, owner);

      // The name the administrator gave the key, kept apart from the names already in use.
      // Like the role it is set at first enrolment only: the console renames after that.
      // A node that is already enrolled keeps its name, and its row is locked here.
      const name =
        givenName && existing.length === 0
          ? await firstFreeName(client, { organizationId, name: givenName, exceptId: nodeId })
          : `Go-Node-${publicKeyHex.slice(0, 8)}`;

      // Who admits the device (ADR 0045). A held one is enrolled like any other and stays out of every netmap
      // until an administrator approves it.
      // Nor does a key admit it whose maker the shared sign-in refuses: it comes back as without one.
      const admitting =
        consumedKey && !(await EnrollmentService.refusedByProvider(client, ownerId)) ? consumedKey : null;
      const readmitted = existing.length > 0 && (await DeviceAdmission.onReturn(client, existing[0], admitting));
      const admission =
        existing.length > 0 ? null : await DeviceAdmission.forNewDevice(client, organizationId, consumedKey);

      // organization_id, like role and country, is set at first enrolment only.
      await client.query(
        `INSERT INTO nodes (
           id, user_id, name, role, ip_class, country_code, city, asn,
           is_healthy, public_key, overlay_ipv4, overlay_ipv6, endpoints, organization_id, location_source,
           admission_hold, key_expires_at, key_auto_renew, key_lifetime_days
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18)
         ON CONFLICT (id) DO UPDATE SET
           is_healthy = TRUE,
           updated_at = NOW()`,
        [
          nodeId,
          ownerId,
          name,
          role,
          ipClass,
          countryCode,
          city,
          asn,
          publicKeyHex,
          overlayIpv4,
          overlayIpv6,
          endpointsJson,
          organizationId,
          countryCode ? 'agent' : null,
          admission?.hold ?? null,
          admission?.expiresAt ?? null,
          admission?.autoRenew ?? false,
          admission?.lifetimeDays ?? null
        ]
      );

      // A node enrolled before it could state a country, or whose value was cleared as a
      // default (migration 060), gets the operator's explicit one the first time it
      // states it. A country already held, by an administrator or by an earlier
      // registration, is never replaced here: that is the rule role and country follow.
      if (existing.length > 0 && countryCode) {
        await client.query(
          `UPDATE nodes SET country_code = $1, location_source = 'agent' WHERE id = $2 AND country_code IS NULL`,
          [countryCode, nodeId]
        );
      }

      // An enrolled node's stored endpoints are replaced only by a registration that
      // carries a usable one. A node registers again whenever its credential stops
      // working (a lifted quarantine, an expired credential, a restored database), and
      // it does so from a state where it may have nothing to report yet: an empty list
      // says that, not that the node has no address. Writing it over the stored
      // endpoints left every peer that fetched its netmap before the node's next
      // heartbeat with a peer it could not send a handshake to.
      let endpointsChanged = false;
      let versionAdvanced = false;
      if (existing.length > 0 && offered.endpoints.length > 0) {
        const recorded = await NetmapService.recordEndpoints(nodeId, req.body.endpoints, new Date(), client);
        endpointsChanged = recorded.changed;
        versionAdvanced = recorded.bumped;
      }

      // The transports and capabilities describe the binary that proved possession of
      // the key just now, so unlike role or country they follow every registration: a
      // node upgraded to a build with DERP must be offered DERP, and one downgraded must
      // stop being offered it. Unknown values are not stored.
      if (await TransportPolicyService.recordNodeCapability(nodeId, capability, client)) {
        versionAdvanced = true;
      }

      // The declared position is written only while the row has none, which is the
      // same rule the country follows: a re-registration cannot move an enrolled node.
      // A node enrolled before it could declare a position gets one the first time it
      // does; a different value later is recorded by describeMismatch and not applied.
      if (declared.latitude !== null) {
        await client.query(
          `UPDATE nodes SET
             latitude = $1,
             longitude = $2,
             city = CASE WHEN city IS NULL OR city = '' THEN $3 ELSE city END,
             location_source = COALESCE(location_source, 'agent')
           WHERE id = $4 AND latitude IS NULL AND longitude IS NULL`,
          [declared.latitude, declared.longitude, city, nodeId]
        );
      }

      // Recorded rather than refused: the node is told nothing and keeps running with
      // the attributes the control plane holds, so a node with a stale configuration
      // still enrols, while an attempt to move a node onto the exit path leaves a
      // trace. Written after the upsert, so a failed write does not leave an event
      // describing a change that did not happen.
      if (mismatch) {
        const auditOrganizationId = organizationId;
        afterCommit.push(() =>
          logAuditEvent({
            eventType: 'node.reregister_mismatch',
            organizationId: auditOrganizationId,
            severity: 'warn',
            targetId: nodeId,
            targetType: 'node',
            message: `Re-registration of ${nodeId} asked for ${mismatch.changed.join(', ')} different from the stored value; the stored values were kept`,
            ipAddress: req.ip,
            metadata: mismatch
          })
        );
      }

      // Rules expand to one entry per peer, so the compiled policy changes when the
      // fleet changes, not only when the rules do. Missing this is the subtle failure:
      // rules stay identical while the peers they expand to do not.
      if (existing.length === 0) {
        await AclEngine.bumpEpoch('acl', client);
        if (admission.hold) {
          const waitingOrganization = organizationId;
          afterCommit.push(() => {
            logAuditEvent({
              eventType: 'NODE_AWAITS_APPROVAL',
              organizationId: waitingOrganization,
              severity: 'warn',
              targetId: nodeId,
              targetType: 'node',
              message: `Device ${nodeId} joined with a pre-auth key and waits for approval`,
              ipAddress: req.ip,
              metadata: { preauth_key_id: consumedKey?.id ?? null, role }
            });
            NodeLive.notifyNodeUpdated(nodeId, { immediate: true });
          });
        }
      } else if (readmitted) {
        // Letting it back in has already moved the version its peers watch.
        const readmittedOrganization = organizationId;
        afterCommit.push(() =>
          logAuditEvent({
            eventType: 'NODE_APPROVE',
            organizationId: readmittedOrganization,
            severity: 'info',
            targetId: nodeId,
            targetType: 'node',
            message: `Device ${nodeId} let back in by a pre-approved pre-auth key`,
            ipAddress: req.ip,
            metadata: { from: existing[0].admission_hold, preauth_key_id: consumedKey.id }
          })
        );
      } else if (!versionAdvanced) {
        // The peers re-fetch only when the version moves. A node that moved, or that was
        // unhealthy and is now back in every peer set (registration marks it healthy),
        // changed what they must hold. The heartbeat's debounce does not apply: it is
        // there for an address that flaps every 15 s, and registration is not periodic.
        const revived = !existing[0].is_healthy && !existing[0].is_quarantined;
        if (endpointsChanged || revived) {
          await NetmapService.bumpVersion(client);
        }
      }

      // The proof just given is the node's; a credential from before may be in other hands, where it would be renewed
      // for as long as it is used.
      await NodeCredentialService.revokeNodeCredentials(nodeId, client);
      const cred = await NodeCredentialService.mintCredential(nodeId, 24, client);
      const telemetrySession = await NativeTelemetry.startSession(client, nodeId);

      afterCommit.push(() =>
        logger.info(`[GO-BRIDGE] Registered ${nodeId} (${role}) with overlay ${overlayIpv4} / ${overlayIpv6}`)
      );

      // Field names and shape must match control.RegisterResponse exactly.
      return {
        assigned_node_id: nodeId,
        overlay_ipv4: overlayIpv4,
        overlay_ipv6: overlayIpv6,
        relays: [],
        lease_expiry_utc: Math.floor(Date.now() / 1000) + 86400,
        network_psk_hex: '',
        // Real epochs, not zero. The node stores these and compares later heartbeats
        // against them; returning 0 here made `hbResp.PolicyEpoch > policyEpoch`
        // permanently false, so a running node never learned that an ACL rule had
        // changed. Policy delivery worked at enrolment and never again.
        policy_epoch: await AclEngine.getEpoch('acl', client),
        route_epoch: await AclEngine.getEpoch('routes', client),
        credential: cred.credential,
        credential_expires_at: cred.expiresAt,
        telemetry_session: telemetrySession
      };
    });
    return res.json(result);
  } catch (err) {
    if (err.auditEvent) {
      await logAuditEvent(err.auditEvent).catch((auditError) =>
        logger.error(`[GO-BRIDGE] Refused registration audit failed: ${auditError.message}`)
      );
    }
    logger.error(`[GO-BRIDGE] Registration failed: ${err.message}`);
    return res
      .status(err.status || 500)
      .json({ error: publicMessage(err), ...(err.code && err.status ? { code: err.code } : {}) });
  }
});

// POST /v4/control/relay/admission
//
// The node keys a DERP relay may admit, for the relay's admission cache
// (internal/derpwire/admission.go). Service-only: the caller must present an enabled
// relay's own credential. A fleet token, a node credential or a console session names
// no relay and is refused, so no node can list the fleet's keys. The snapshot carries
// its own absolute lifetimes, a short one and a longer one for a relay that hears nothing
// from here at all; a relay that cannot refresh stops admitting when they end. One that
// lived on the longer one says so with its first question that is answered.
router.post('/relay/admission', async (req, res) => {
  try {
    const relayId = await TransportPolicyService.authenticateRelay(req.get('authorization'));
    if (!relayId) {
      return res.status(401).json({ error: 'relay credential required' });
    }
    const snapshot = await TransportPolicyService.admissionSnapshot();
    const alone = Math.floor(clampNumber(req.get('x-sovereign-relay-silence'), 0, 86400, 0));
    if (TransportPolicyService.livedAlone(relayId, alone)) {
      logAuditEvent({
        eventType: 'RELAY_LIVED_ON_OLD_LIST',
        organizationId: null, // A relay belongs to the platform.
        severity: 'warn',
        targetId: relayId,
        targetType: 'relay',
        message: `Relay ${relayId} heard nothing from this server and kept the devices of a list that was ${alone} seconds old`,
        ipAddress: req.ip,
        metadata: { seconds: alone }
      }).catch((err) => logger.error(`[GO-BRIDGE] Relay silence audit failed: ${err.message}`));
    }
    res.set('Cache-Control', 'no-store');
    return res.json(snapshot);
  } catch (err) {
    logger.error(`[GO-BRIDGE] Relay admission failed: ${err.message}`);
    // To a relay 503 is silence: it goes on with the list it has for an hour (ADR 0096). Nothing else may look like it.
    if (databaseIsAway(err)) return res.status(503).json({ error: 'the database does not answer yet' });
    return res.status(500).json({ error: 'admission snapshot unavailable' });
  }
});

// POST /v4/control/heartbeat
// An unusable client_transport is dropped before validation: it costs the transport display, never the beat.
const heartbeatBody = [normalizeRegisterBody, ClientTransport.dropUnusableFromBody];
router.post('/heartbeat', heartbeatBody, validateRequest('HeartbeatRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) {
      return res.status(auth.status).json(authRefusal(auth));
    }

    const nodeId = String(req.body.node_id || '').trim();
    if (!nodeId) {
      // Answering 200 to a heartbeat that was thrown away is how this went unnoticed
      // for so long: neither side logged anything.
      return res.status(400).json({ error: 'node_id is required' });
    }

    const cpuPct = clampNumber(req.body.cpu_usage_pct, 0, 100, 0);
    const memMb = clampNumber(req.body.memory_usage_mb, 0, Number.MAX_SAFE_INTEGER, 0);
    // A node without a battery sensor sends no figure: store none rather than 100 %.
    const batteryPct = clampNumber(req.body.battery_level_pct, 0, 100, null);
    // Limited, never refused: a node that is refused gets no policy and no revocations either.
    const txBytes = clampNumber(req.body.tx_bytes_sec, 0, HeartbeatBuffer.MAX_BEAT_BYTES, 0);
    const rxBytes = clampNumber(req.body.rx_bytes_sec, 0, HeartbeatBuffer.MAX_BEAT_BYTES, 0);
    // Capped at a minute: a larger value is a broken clock or a forged body, not a
    // round trip, and it would drag every average that reads this column.
    const rttMs = clampNumber(req.body.rtt_ms, 0, 60000, 0);

    // The node must exist before its heartbeat is buffered, otherwise an unknown id
    // accumulates state that no flush can ever apply.
    const known = await runQuery(
      `SELECT n.id, n.is_quarantined, n.quarantine_reason, n.last_heartbeat, n.admission_hold, n.key_expires_at,
              n.key_auto_renew, n.key_lifetime_days, n.created_at, n.key_rotated_at, n.key_rotation_requested_at,
              n.node_capabilities, n.profile_gateway_endpoint, n.beside_server, o.device_key_rotation_days,
              o.device_key_rotation_since, n.device_kind, n.organization_id
         FROM nodes n LEFT JOIN organizations o ON o.id = n.organization_id WHERE n.id = $1`,
      [nodeId],
      'SELECT is_quarantined, quarantine_reason, last_heartbeat FROM nodes WHERE id = ?',
      [nodeId]
    );

    if (known.length === 0) {
      return res.status(404).json({ error: `unknown node_id ${nodeId}` });
    }

    // Being heard from is what keeps a renewing key alive. Only the node's own credential counts.
    if (auth.node && auth.node.id === nodeId) await DeviceAdmission.renew(known[0]);

    // Relay homes the node reports. A report the control plane cannot use is ignored
    // inside; the beat itself is never refused for it.
    await TransportPolicyService.recordRelayHomes(nodeId, req.body);

    if (req.body.telemetry) {
      await NativeTelemetry.record(nodeId, auth.node?.credentialId, req.body.telemetry);
    }

    // A profile gateway's word on the handshakes of the devices it serves (ADR 0029). Only
    // a credential bound to this node id speaks for it; the service then believes it only
    // for profile devices of the gateway's own organisation.
    if (auth.node && auth.node.id === nodeId) {
      await ProfileHandshake.record(nodeId, req.body.peer_paths);
      await ProfileHandshake.recordRtt(nodeId, req.body.peer_paths);
      await PeerPaths.record(nodeId, req.body.peer_paths);
      if (req.body.lan_shares) await HomeNetwork.record(nodeId, req.body.lan_shares);
      if (req.body.door_pages) await DoorPages.record(nodeId, req.body.door_pages);
      if (req.body.door_request) await DoorCertificates.record(nodeId, req.body.door_request);
      if (req.body.link_uses) await Links.record(nodeId, req.body.link_uses);
      if (req.body.name_filter) await NameFilter.record(nodeId, req.body.name_filter);
      if (req.body.split_dns) await SplitDns.record(nodeId, req.body.split_dns);
      if (req.body.router_port && (await RouterPort.record(nodeId, req.body.router_port))) {
        NodeLive.notifyNodeUpdated(nodeId);
      }
      if (req.body.storage) await StorageAlerts.record(nodeId, req.body.storage);
    }

    // An app device's own word about its connection method and its exit. Only the node's own
    // credential speaks for it, it is shown to the owner and administrators, and nothing decides
    // anything from it (services/ClientTransport.js).
    if (auth.node && auth.node.id === nodeId && req.body.client_transport) {
      await ClientTransport.record(nodeId, req.body.client_transport);
    }

    // A node heard from again after silence has changed state for anyone watching: the
    // open consoles read it again. A node beating on schedule announces nothing.
    const previousBeat = known[0].last_heartbeat ? new Date(known[0].last_heartbeat).getTime() : 0;
    if (Date.now() - previousBeat > 60_000) NodeLive.notifyNodeUpdated(nodeId);
    if (Date.now() - previousBeat > 120_000 && auth.node?.id === nodeId) await StorageAlerts.resume(nodeId);

    // The attestation the node sends with every beat. It was decoded off the wire and
    // then dropped on the floor, which is why posture_checks on every row still held
    // the schema's fabricated default. Null for anything the node did not measure;
    // null for the whole document when it sent no attestation, so a beat without one
    // leaves the stored posture alone rather than blanking it.
    const posture = buildPostureDocument(req.body.posture);

    // Buffered rather than written straight through: at 100,000 nodes beating every
    // 15 seconds this endpoint alone would be 6,667 UPDATEs per second against a
    // table with 11 indexes. See services/HeartbeatBuffer.js.
    //
    // latency_ms carries the round trip the node measured on its previous heartbeat.
    // An earlier handler filled this column with `floor(random() * 50 + 10)`, so the
    // console showed an invented figure for every node; it was then left unwritten
    // until the node could measure something real, which pkg/control/client.go now
    // does. A node that has not measured one yet sends 0 and the column stays empty.
    const buffered = await HeartbeatBuffer.record(nodeId, {
      txBytes,
      rxBytes,
      cpuPct,
      memMb,
      batteryPct,
      rttMs,
      posture
    });

    if (!buffered) {
      // Valkey unavailable: fall back to writing through, so a cache outage costs
      // throughput rather than telemetry. COALESCE keeps the stored posture when this
      // beat carried no attestation.
      const postureJson = posture === null ? null : JSON.stringify(posture);

      await runQuery(
        `UPDATE nodes SET
         tx_bytes = LEAST(tx_bytes + $1::numeric, ${HeartbeatBuffer.MAX_COUNTER}),
         rx_bytes = LEAST(rx_bytes + $2::numeric, ${HeartbeatBuffer.MAX_COUNTER}),
         cpu_usage_pct = $3,
         memory_usage_pct = $4,
         battery_pct = $5,
         latency_ms = $6,
         posture_checks = COALESCE($7::jsonb, posture_checks),
         is_healthy = TRUE,
         last_heartbeat = NOW(),
         updated_at = NOW()
       WHERE id = $8`,
        [txBytes, rxBytes, cpuPct, memMb, batteryPct, rttMs, postureJson, nodeId],
        `UPDATE nodes SET
         tx_bytes = tx_bytes + ?,
         rx_bytes = rx_bytes + ?,
         cpu_usage_pct = ?,
         memory_usage_pct = ?,
         battery_pct = ?,
         latency_ms = ?,
         posture_checks = COALESCE(?, posture_checks),
         is_healthy = 1,
         last_heartbeat = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
        [txBytes, rxBytes, cpuPct, memMb, batteryPct, rttMs, postureJson, nodeId]
      );
    }

    // Endpoint intake. Nothing told a node where a peer actually is: the registration
    // accepted an endpoint list and then nothing ever updated it, so a node that moved
    // was unreachable until it re-enrolled. The node now reports its candidates on
    // every beat, and the control plane validates them before any other node is told
    // to dial them.
    //
    // A rejected candidate is logged with its reason rather than silently dropped, and
    // it never fails the heartbeat: telemetry from a node with one bad address is
    // still telemetry.
    const endpointResult = await NetmapService.recordEndpoints(nodeId, req.body.endpoints);
    if (endpointResult.rejected.length > 0 || endpointResult.truncated) {
      const reasons = endpointResult.rejected.map((r) => `${r.entry} (${r.reason})`).join(', ');
      logger.warn(
        `[GO-BRIDGE] ${nodeId} reported ${endpointResult.rejected.length} unusable endpoint(s)` +
          `${endpointResult.truncated ? ` and more than ${NetmapService.MAX_ENDPOINTS}` : ''}` +
          `${reasons ? `: ${reasons}` : ''}`
      );
    }

    const quarantined = Boolean(known[0].is_quarantined);
    const quarantineReason = known[0].quarantine_reason || '';

    let rotatedCred = null;
    if (auth.token && auth.node && auth.node.credentialId) {
      const rot = await NodeCredentialService.checkAndRotateCredential(auth.node.credentialId, nodeId);
      if (rot.rotated) {
        rotatedCred = rot;
      }
    }

    const responsePayload = {
      acknowledged: true,
      force_rekey: false,
      drain_and_exit: false,
      // The only channel that reaches a running node. It was always empty, so
      // revoking a peering agreement changed a database row and left the tunnel up.
      revoked_keys: await RevocationEngine.activeRevocations(known[0]),
      is_quarantined: quarantined,
      quarantine_reason: quarantineReason,
      // This is the only channel that tells a running node its policy is stale.
      policy_epoch: await AclEngine.getEpoch('acl'),
      route_epoch: await AclEngine.getEpoch('routes'),
      // The one number a node with the data plane on compares against what it holds.
      // It replaces both epochs above on the node side; they stay on the wire for a
      // node running without the data plane.
      netmap_version: await NetmapService.getVersion()
    };

    if (auth.node && (await KeyRotation.wanted(known[0]))) responsePayload.rotate_key = true;
    if (auth.node?.id === nodeId) {
      const checks = await ServiceCheck.askedOf(known[0]);
      if (checks.length > 0) responsePayload.service_checks = checks;
      await ServerWatch.whereIs(known[0], req.ip, req.body.endpoints);
      const watch = await ServerWatch.answer(known[0], req.body.server_watch);
      if (watch) {
        res.set('Cache-Control', 'no-store');
        responsePayload.server_watch = watch;
      }
      // What fails here must not cost a gateway its heartbeat.
      const wake = await ConnectWake.askedOf(known[0]).catch((err) => {
        logger.error(`[WAKE] ${nodeId} is not asked: ${err.message}`);
        return [];
      });
      if (wake.length > 0) responsePayload.wake_ports = wake;
    }

    if (rotatedCred) {
      responsePayload.new_credential = rotatedCred.new_credential;
      responsePayload.credential_expires_at = rotatedCred.credential_expires_at;
    }

    return res.json(responsePayload);
  } catch (err) {
    logger.error(`[GO-BRIDGE] Heartbeat failed: ${err.message}`);
    return res.status(err.status || 500).json({ error: publicMessage(err), ...(err.code ? { code: err.code } : {}) });
  }
});

// POST /v4/control/rotate-key
//
// A node replaces its own key (ADR 0046). It takes the node's credential and proof that it holds both keys: a
// copied credential, or a copied key, is not enough by itself.
router.post('/rotate-key', validateRequest('RotateKeyRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) return res.status(auth.status).json(authRefusal(auth));
    if (!auth.node) return res.status(401).json({ error: 'node credential required' });
    return res.json(await KeyRotation.rotate(auth.node, req.body, req.ip));
  } catch (err) {
    logger.error(`[GO-BRIDGE] Key rotation failed: ${err.message}`);
    return res
      .status(err.status || 500)
      .json({ error: publicMessage(err), ...(err.code && err.status ? { code: err.code } : {}) });
  }
});

// POST /v4/control/discover
//
// Peer and bridge discovery. Until this existed a node enrolled, received an overlay
// address, and then had no way to learn that any other node existed -- so there was
// no mesh, only a registration table that the console drew as a topology.
//
// Requires the enrolment token: this returns the node inventory, including public
// keys and endpoints, which is not something an unauthenticated caller should be able
// to enumerate.
router.post('/discover', validateRequest('DiscoverRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req, { allowFleetToken: true });
    if (!auth.ok) {
      return res.status(auth.status).json(authRefusal(auth));
    }

    const targetCountry = String(req.body.target_country || '')
      .slice(0, 2)
      .toUpperCase();
    const targetAsn = Number(req.body.target_asn) || 0;
    const ipClass = String(req.body.ip_class || '').toUpperCase();
    const explicitHostId = String(req.body.explicit_host_id || '').trim();
    const limit = clampNumber(req.body.limit, 1, 100, 20);

    // Only healthy, unquarantined relays and exit bridges are routable. A client
    // origin has nothing to offer another node.
    const filters = ["role IN ('EXIT_BRIDGE', 'RELAY', 'HYBRID')", 'is_healthy = TRUE', 'is_quarantined = FALSE'];
    const params = [];
    // Where a node is belongs to its own organisation (ADR 0042). The caller's
    // organisation: its node's, or, for a fleet-token caller that names no node, the one
    // the token enrols into. A peer of another organisation (compartment peering) is
    // still offered where the data plane needs it, but without a country or city, and a
    // country filter never matches it, so the filter cannot be used to probe it.
    let callerOrganization = null;

    const add = (clause, value) => {
      params.push(value);
      filters.push(clause.replace('$$', `$${params.length}`));
    };

    let udpPeers = null;
    if (auth.node) {
      // A node credential names one overlay participant, not the whole fleet.
      // Use the same peer set its WireGuard device receives: organisation,
      // compartment peering, compiled policy and key revocation all apply before
      // ranking or LIMIT, including requests for an explicit foreign relay.
      const netmap = await NetmapService.buildNetmap(auth.node.id, (end) => res.on('close', end));
      if (!netmap) return res.status(401).json({ error: 'invalid node credential' });
      callerOrganization = await organizationOfNode(auth.node.id);
      add(
        'id = ANY($$::text[])',
        netmap.peers.map((peer) => peer.node_id)
      );
      // Exactly the UDP endpoints its netmap carries: a pair the transport policy
      // limits to DERP gets none here either.
      udpPeers = new Set(
        netmap.peers
          .filter((peer) => !peer.allowed_transports || peer.allowed_transports.includes('udp'))
          .map((peer) => peer.node_id)
      );
    }

    if (!auth.node) {
      // The fleet token is held by the deployment's operator and names no node. It sees
      // the organisation it enrols nodes into, never the others.
      callerOrganization = await fleetOrganization();
      add("COALESCE(organization_id, 'org-default') = $$", callerOrganization);
    }

    if (explicitHostId) add('id = $$', explicitHostId);
    if (targetCountry) {
      params.push(callerOrganization);
      const org = `$${params.length}`;
      params.push(targetCountry);
      filters.push(`(COALESCE(organization_id, 'org-default') = ${org} AND country_code = $${params.length})`);
    }
    if (targetAsn) add('asn = $$', targetAsn);
    if (ipClass) add('ip_class = $$', ipClass);

    const where = filters.join(' AND ');

    // Ordering is the routing decision: prefer low latency, then low risk. Nodes that
    // have never reported are ranked last rather than excluded, so a fresh mesh still
    // discovers its own members.
    const order = `ORDER BY
      (last_heartbeat IS NULL) ASC,
      latency_ms ASC,
      risk_score ASC,
      created_at ASC`;

    const pgSql = `SELECT id, public_key, overlay_ipv4, endpoints, country_code, city, asn,
                          ip_class, latency_ms, risk_score, last_heartbeat,
                          COALESCE(organization_id, 'org-default') AS organization_id
                     FROM nodes WHERE ${where} ${order} LIMIT $${params.length + 1}`;

    const rows = await runQuery(pgSql, [...params, limit]);
    if (!udpPeers) udpPeers = await TransportPolicyService.udpReachable(rows.map((row) => row.id));

    // The nodes table holds hex from Go nodes and base64 from console-minted keys.
    // The wire field is public_key_hex, so the base64 form must be converted or the
    // node receives a key it cannot decode.
    const bridges = rows
      .map((row) => ({ ...row, public_key_hex: normalisePublicKeyHex(row.public_key) }))
      .filter((row) => row.public_key_hex !== null)
      .map((row, index) => ({
        node_id: row.id,
        public_key_hex: row.public_key_hex,
        overlay_ipv4: row.overlay_ipv4,
        endpoints: udpPeers.has(row.id) ? parseEndpoints(row.endpoints) : [],
        capability: {
          enabled: true,
          // Unknown stays empty; another organisation's peers carry no location at all.
          country_code: row.organization_id === callerOrganization ? row.country_code || '' : '',
          city: row.organization_id === callerOrganization ? row.city || '' : '',
          asn: Number(row.asn) || 0,
          ip_class: row.ip_class || 'RESIDENTIAL',
          max_bandwidth_kbps: 0,
          max_concurrent_streams: 0,
          allow_udp: true,
          ac_power_only: false
        },
        // Descending, so the first result scores highest. The ordering above already
        // encodes the preference; this exposes it to a client that wants to re-rank.
        score: Number((1 - index / Math.max(rows.length, 1)).toFixed(4))
      }));

    return res.json({ bridges });
  } catch (err) {
    if (err.status === 503) return res.destroyed ? undefined : res.status(503).json({ error: err.message });
    logger.error(`[GO-BRIDGE] Discovery failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/changes
//
// Held open until the netmap version differs from the one the node has seen (ChangeWatch). Only a node credential
// is accepted, and the node is the credential's: the body names none.
router.post('/changes', async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    if (!auth.node) return res.status(401).json({ error: 'node credential required' });
    const seen = req.body?.netmap_version;
    if (!Number.isSafeInteger(seen) || seen < 0) {
      return res.status(400).json({ error: 'netmap_version must be a whole number' });
    }
    const version = await ChangeWatch.next(auth.node.id, seen, (end) => res.on('close', end));
    if (version === null) {
      if (res.destroyed) return undefined;
      // Not an answer about the version: the node waits a little before it asks again.
      return res.status(503).set('Connection', 'close').json({ error: 'the wait was ended' });
    }
    return res.json({ netmap_version: version });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Change wait failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/probe/poll
//
// The connection test (ADR 0042). A profile gateway holds this request open; it answers
// the moment a console user asks for a probe of one of the devices the gateway serves, or
// with an empty list after ProbeService.POLL_HOLD_MS. Only a node credential is accepted,
// and a request is handed only to the gateway that serves the device. The body carries
// nothing, so there is nothing to validate beyond the credential.
router.post('/probe/poll', async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) return res.status(auth.status).json(authRefusal(auth));
    if (!auth.node) return res.status(401).json({ error: 'node credential required' });
    let hangedUp = false;
    res.on('close', () => {
      hangedUp = true;
    });
    const requests = await ProbeService.claim(auth.node.id, { aborted: () => hangedUp });
    if (hangedUp) return undefined;
    return res.json({ requests });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Probe poll failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/probe/result
//
// The gateway's answer to one request: replied (with rtt_ms) or not. Believed only from
// the gateway the request names.
router.post('/probe/result', async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) return res.status(auth.status).json(authRefusal(auth));
    if (!auth.node) return res.status(401).json({ error: 'node credential required' });
    const body = req.body || {};
    const outcome = await ProbeService.answer(auth.node.id, body.request_id, body);
    return res.status(outcome.http).json(outcome.body);
  } catch (err) {
    logger.error(`[GO-BRIDGE] Probe result failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

/** Only a node, with its own credential. Before the contract, so that nobody else learns what it asks for. */
async function requireNode(req, res, next) {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    if (!auth.node) return res.status(401).json({ error: 'node credential required' });
    return next();
  } catch (err) {
    return next(err);
  }
}

// POST /v4/control/decoys
//
// The decoys of a node as they are, and who tried them (ADR 0055). Believed only about the node's own decoys.
// Whether a service answers that somebody cannot open (ADR 0079). Believed only from the node that was asked.
router.post('/service-check', requireNode, validateRequest('ServiceCheckResult'), async (req, res) => {
  try {
    const known = await ServiceCheck.answer(req.node.id, req.body.id, req.body.answers);
    return known ? res.json({ ok: true }) : res.status(409).json({ error: 'not asked, or answered already' });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Service check failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.post('/decoys', requireNode, validateRequest('DecoyReport'), async (req, res) => {
  try {
    // An address with a zone passes isIP, and is no address of the mesh.
    if (req.body.touches.some((t) => net.isIP(t.peer_address) === 0 || t.peer_address.includes('%'))) {
      return res.status(400).json({ error: 'peer_address is not an address' });
    }
    if ([...req.body.active, ...req.body.in_use].some((port) => port < 1 || port > 65535)) {
      return res.status(400).json({ error: 'a port is a number from 1 to 65535' });
    }
    await DecoyService.report(req.node.id, req.body);
    return res.json({ ok: true });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Decoy report failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/name-list
//
// A list of names that is not answered, by its hash (ADR 0072): the same for every node.
router.post('/name-list', requireNode, nameListLimiter, validateRequest('NameListRequest'), async (req, res) => {
  try {
    const packed = await NameLists.packed(req.body.sha256);
    if (!packed) return res.status(404).json({ error: 'there is no such list' });
    return res.type('application/gzip').send(packed);
  } catch (err) {
    logger.error(`[GO-BRIDGE] List of names failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/sync-acls
//
// Policy delivery. pkg/acl compiles and enforces zero-trust policy correctly and was
// handed nothing, because this endpoint did not exist -- so every rule configured in
// the console had no effect on any node.
//
// The node sends the epoch it currently holds. An unchanged epoch is answered without
// compiling or transferring a policy: at fleet scale that is the difference between
// every node pulling a full policy every 15 seconds and almost none of them doing so.
router.post('/sync-acls', validateRequest('ACLSyncRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) {
      return res.status(auth.status).json(authRefusal(auth));
    }

    const nodeId = String(req.body.node_id || '').trim();
    if (!nodeId) {
      return res.status(400).json({ error: 'node_id is required' });
    }

    const currentEpoch = Number(req.body.policy_epoch) || 0;
    const epoch = await AclEngine.getEpoch('acl');

    if (currentEpoch === epoch) {
      // Up to date. A null policy tells the client to keep what it has; sending the
      // same policy again would be a full transfer to say nothing changed.
      return res.json({ new_policy_epoch: epoch, policy: null });
    }

    const policy = await AclEngine.compilePolicyFor(nodeId);
    if (!policy) {
      return res.status(404).json({ error: `unknown node_id ${nodeId}` });
    }

    return res.json({ new_policy_epoch: policy.epoch, policy });
  } catch (err) {
    logger.error(`[GO-BRIDGE] ACL sync failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/sync-routes
//
// Subnet route delivery. A route says "this subnet is reachable through these peers".
// Nodes could never learn that, because this endpoint did not exist.
//
// Same epoch protocol as ACL sync: an unchanged epoch is answered without building or
// transferring the route set.
router.post('/sync-routes', validateRequest('RouteSyncRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) {
      return res.status(auth.status).json(authRefusal(auth));
    }

    const nodeId = String(req.body.node_id || '').trim();
    if (!nodeId) {
      return res.status(400).json({ error: 'node_id is required' });
    }

    const currentEpoch = Number(req.body.route_epoch) || 0;
    const epoch = await AclEngine.getEpoch('routes');

    if (currentEpoch === epoch) {
      return res.json({ new_route_epoch: epoch, routes: [] });
    }

    const known = await runQuery('SELECT id FROM nodes WHERE id = $1', [nodeId], 'SELECT id FROM nodes WHERE id = ?', [
      nodeId
    ]);

    if (known.length === 0) {
      return res.status(404).json({ error: `unknown node_id ${nodeId}` });
    }

    return res.json({ new_route_epoch: epoch, routes: await RouteEngine.routesFor(nodeId) });
  } catch (err) {
    logger.error(`[GO-BRIDGE] Route sync failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /v4/control/netmap
//
// One complete document per node: this node's overlay addresses, the peers it may
// talk to with their keys and endpoints, the compiled policy its filter enforces, the
// routes it installs, and the keys it must drop. It is what replaces the peer file
// the WP-201 spike read from disk.
//
// The node sends the version it holds. An unchanged version is answered with a flag
// and nothing else: at fleet scale the alternative is every node pulling its whole
// peer set every fifteen seconds.
//
// Authenticated like /v4/control/sync-acls, which is the fleet-wide enrolment token.
// That token does not bind a request to a node, so any node holding it can ask for
// any other node's netmap. This is the same limitation the ACL and route endpoints
// already have and it is WP-103's to close; it is recorded in ADR 0020 rather than
// papered over here.
router.post('/netmap', validateRequest('NetmapRequest'), async (req, res) => {
  try {
    const auth = await checkNodeAuth(req);
    if (!auth.ok) {
      return res.status(auth.status).json(authRefusal(auth));
    }

    const nodeId = String(req.body.node_id || '').trim();
    if (!nodeId) {
      return res.status(400).json({ error: 'node_id is required' });
    }

    const held = Number(req.body.version) || 0;
    const version = await NetmapService.getVersion();

    if (held === version) {
      return res.json({ version, unchanged: true });
    }

    const netmap = await NetmapService.buildNetmap(nodeId, (end) => res.on('close', end));
    if (!netmap) {
      return res.status(404).json({ error: `unknown node_id ${nodeId}` });
    }

    // Added here rather than in the service so that two builds of the same database
    // state are byte-identical and the determinism can be asserted on the bytes.
    netmap.generated_at_unix = Math.floor(Date.now() / 1000);

    return res.json(netmap);
  } catch (err) {
    // The node keeps the netmap it has and asks again.
    if (err.status === 503) return res.destroyed ? undefined : res.status(503).json({ error: err.message });
    logger.error(`[GO-BRIDGE] Netmap build failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Note: /v4/control/circuit is handled by the discrete onion feature module (WP-107)

/**
 * Compare what a re-registration asks for against what is stored.
 *
 * Returns null when they agree, so an ordinary re-enrolment writes no audit event
 * and the ledger holds only the attempts that wanted something changed.
 */
function describeMismatch(stored, requested) {
  const fields = [
    ['role', stored.role, requested.role],
    ['ip_class', stored.ip_class, requested.ipClass],
    ['country_code', stored.country_code, requested.countryCode]
  ];

  // An unknown country on either side is not a disagreement: a stored NULL is filled by
  // the registration, and a node that states none asks for nothing to change.
  const changed = fields
    .filter(([field, was, asked]) => was !== asked && (field !== 'country_code' || (was && asked)))
    .map(([field]) => field);

  // A node that declares a position when the row already holds one. The columns are
  // single-precision on PostgreSQL, hence the tolerance.
  const declared = requested.declared;
  const moved =
    declared &&
    declared.latitude !== null &&
    stored.latitude !== null &&
    stored.longitude !== null &&
    (Math.abs(Number(stored.latitude) - declared.latitude) > COORDINATE_TOLERANCE ||
      Math.abs(Number(stored.longitude) - declared.longitude) > COORDINATE_TOLERANCE);
  if (moved) changed.push('latitude', 'longitude');

  if (changed.length === 0) return null;

  const storedValues = { role: stored.role, ip_class: stored.ip_class, country_code: stored.country_code };
  const requestedValues = { role: requested.role, ip_class: requested.ipClass, country_code: requested.countryCode };
  if (moved) {
    storedValues.latitude = Number(stored.latitude);
    storedValues.longitude = Number(stored.longitude);
    requestedValues.latitude = declared.latitude;
    requestedValues.longitude = declared.longitude;
  }

  return { changed, stored: storedValues, requested: requestedValues };
}

// Degrees. Larger than the single-precision rounding of the REAL columns, smaller than
// anything a person would type as a different place.
const COORDINATE_TOLERANCE = 0.001;

/**
 * Read the declared latitude and longitude from a registration's capability object.
 *
 * Both absent means the node declared nothing. Anything else must be a pair of JSON
 * numbers inside the geographic range: half a coordinate, a string or an out-of-range
 * value is refused, not stored as something plausible.
 */
function parseDeclaredCoordinates(capability) {
  const lat = capability.latitude;
  const lon = capability.longitude;
  const absent = (v) => v === undefined || v === null;

  if (absent(lat) && absent(lon)) return { latitude: null, longitude: null };
  if (absent(lat) || absent(lon)) {
    return { error: 'latitude and longitude must be declared together' };
  }
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { error: 'latitude and longitude must be numbers' };
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return { error: 'latitude must be within [-90, 90] and longitude within [-180, 180]' };
  }
  return { latitude: lat, longitude: lon };
}

/** The organisation of one node ('org-default' when none is recorded). */
async function organizationOfNode(nodeId) {
  const rows = await runQuery(
    "SELECT COALESCE(organization_id, 'org-default') AS organization_id FROM nodes WHERE id = $1",
    [nodeId]
  );
  return rows[0] ? rows[0].organization_id : 'org-default';
}

/** The organisation a fleet-token enrolment lands in: its owner's, as registration decides. */
async function fleetOrganization() {
  const rows = await runQuery(
    `SELECT COALESCE(u.organization_id, 'org-default') AS organization_id
       FROM users u
      WHERE u.id = COALESCE((SELECT id FROM users WHERE id = $1), (SELECT id FROM users WHERE role = 'super-admin' ORDER BY created_at LIMIT 1))`,
    [process.env.SOVEREIGN_GO_BRIDGE_OWNER_ID || '']
  );
  return rows[0] ? rows[0].organization_id : 'org-default';
}

/** Endpoints are JSONB on PostgreSQL and a TEXT column on SQLite. */
function parseEndpoints(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

module.exports = router;
module.exports.deriveNodeId = deriveNodeId;
