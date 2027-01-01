const express = require('express');
const router = express.Router();
const { authenticateToken, requireRole } = require('../../middleware/auth');
const NukeEngine = require('./NukeEngine');
const CanaryService = require('../../services/CanaryService');
const AlertService = require('../../services/AlertService');
const { deletionRefusal } = require('../../services/AccountRemoval');
const { RemovalError } = require('../../services/MemberRemoval');
const { isPostgres, getPgPool } = require('../../db/index');
const { logAuditEvent } = require('../../utils/audit');
const { ownerCheckInLimiter } = require('../../middleware/rateLimit');
const { requireOwnPassword, auditRejection } = require('../../middleware/ownPassword');

// =============================================================================
// TIER 3: Warrant Canary
//
// The three public canary handlers moved to routes/canary.js. They were the only
// reason this router was also mounted at the root of the origin, which published
// every route below outside /api and its rate limiter.
// =============================================================================

// =============================================================================
// TIER 1: User Account Self-Destruct (Auth Required)
// =============================================================================

// 1. Instant Kill
/** A person's own switch. reminder_heard: without a way to reach them, the reminder before the deadline gets to nobody. */
async function personalStatusOf(userId) {
  const [status, heard] = await Promise.all([
    NukeEngine.getPersonalDMSStatus(userId),
    AlertService.personHears(userId)
  ]);
  return { ...status, reminder_heard: heard };
}

/**
 * The three tiers and the canary in one response.
 *
 * The console asked for /nuke/state and nothing served it, so the request 404ed and
 * the client answered from a fixture: the panel reported a personal dead man's
 * switch armed with a 30-day interval, an owner switch pointed at a Matrix webhook,
 * and a valid warrant canary, on a deployment where none of that had been
 * configured. This composes the three status calls that do exist.
 *
 * Each tier is read independently and a failure in one is reported as a failure in
 * that tier, not as an absent switch: for a destructive control, "unknown" and
 * "not armed" must not look the same.
 */
router.get('/state', authenticateToken, async (req, res, next) => {
  try {
    const isOwner = req.user.role === 'super-admin';

    const [userStatus, personalStatus, ownerStatus, canary] = await Promise.all([
      NukeEngine.getUserNukeStatus(req.user.id, req.sessionAuthority?.sessionId).catch((err) => ({
        error: err.message
      })),
      personalStatusOf(req.user.id).catch((err) => ({ error: err.message })),
      isOwner
        ? NukeEngine.getOwnerDMSStatus(req.user.id).catch((err) => ({ error: err.message }))
        : Promise.resolve(null),
      CanaryService.getLatestCanary().catch((err) => ({ error: err.message }))
    ]);

    return res.status(200).json({
      tier1_scheduled_kill: userStatus,
      tier1b_personal_dms: personalStatus,
      // null means this account cannot see the owner switch, which is different
      // from an owner switch that is not armed.
      tier2_owner_dms: ownerStatus,
      tier3_warrant_canary: canary?.error
        ? { error: canary.error }
        : {
            published: Boolean(canary),
            canary_url: canary ? '/api/nuke/canary.txt' : null,
            signature_valid: Boolean(canary?.valid),
            last_signed_at: canary?.published_at || null,
            signer_public_key: canary?.signer_public_key || null,
            is_active: Boolean(canary?.is_active)
          }
    });
  } catch (err) {
    next(err);
  }
});

function requireDeletionPhrase(req, res, next) {
  const { confirmation_text, disclaimer_accepted } = req.body || {};

  if (!confirmation_text || confirmation_text !== 'DELETE MY ACCOUNT' || disclaimer_accepted !== true) {
    return res.status(400).json({
      error: "Confirmation phrase 'DELETE MY ACCOUNT' and disclaimer acceptance required"
    });
  }
  return next();
}

// Also before a timer or a switch that would do it later: whoever holds a session must not leave one running.
const confirmSelfDestruct = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_SELF_DESTRUCT_REJECTED',
  what: 'Account not deleted',
  freshSignIn: true
});

router.post(
  '/user/self-destruct',
  authenticateToken,
  requireDeletionPhrase,
  confirmSelfDestruct,
  async (req, res, next) => {
    try {
      const result = await NukeEngine.executeInstantUserDestruction(req.user.id, req.token, req.user.username);

      return res.status(200).json(result);
    } catch (err) {
      if (err instanceof RemovalError) return res.status(err.status).json({ error: err.message, code: err.code });
      next(err);
    }
  }
);

/** A line in the log for what a person decides about the end of their own account. */
const notePersonalSwitch = (req, eventType, message) =>
  logAuditEvent({
    eventType,
    // About the platform, no single tenant.
    organizationId: null,
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: req.user.id,
    targetType: 'user',
    message,
    ipAddress: req.ip
  });

/**
 * A timer is accepted although nothing would let it delete the account today: that can change before it runs out. The
 * person is told, or they would rely on it.
 */
async function withTimerWarning(result, userId) {
  const refusal = isPostgres() ? await deletionRefusal(userId) : null;
  if (!refusal) return result;
  return { ...result, warning: { code: refusal.code, message: `Not deleted while this holds: ${refusal.message}` } };
}

// 2. Scheduled Kill
router.post('/user/schedule', authenticateToken, confirmSelfDestruct, async (req, res, next) => {
  try {
    const { scheduled_deletion_at } = req.body || {};

    if (!scheduled_deletion_at || scheduled_deletion_at === 'PAST_DATE') {
      return res.status(400).json({
        error: 'Invalid scheduled_deletion_at timestamp'
      });
    }

    const schedDate = new Date(scheduled_deletion_at);
    if (isNaN(schedDate.getTime()) || schedDate.getTime() <= Date.now()) {
      return res.status(400).json({
        error: 'Invalid scheduled_deletion_at timestamp'
      });
    }

    const result = await NukeEngine.scheduleUserDestruction(req.user.id, scheduled_deletion_at, {
      counts: req.confirmationCounts
    });
    notePersonalSwitch(
      req,
      'USER_DELETION_SET',
      `${req.user.username} set the deletion of their account for ${result.scheduled_deletion_at}`
    );
    return res.status(200).json(await withTimerWarning(result, req.user.id));
  } catch (err) {
    next(err);
  }
});

// 3. Cancel Scheduled Kill
// A session alone must not take away what its owner set.
const confirmCallOff = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_SELF_DESTRUCT_REJECTED',
  what: 'Deletion of the account not called off',
  freshSignIn: true
});
router.post('/user/cancel-scheduled', authenticateToken, confirmCallOff, async (req, res, next) => {
  try {
    const result = await NukeEngine.cancelScheduledUserDestruction(req.user.id, {
      counts: req.confirmationCounts
    });
    if (result.was_set) {
      notePersonalSwitch(req, 'USER_DELETION_OFF', `${req.user.username} called off the deletion of their account`);
    }
    return res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

// 4. User Nuke Status
router.get('/user/status', authenticateToken, async (req, res, next) => {
  try {
    const status = await NukeEngine.getUserNukeStatus(req.user.id, req.sessionAuthority?.sessionId);
    return res.status(200).json(status.active ? await withTimerWarning(status, req.user.id) : status);
  } catch (err) {
    next(err);
  }
});

// =============================================================================
// TIER 1b: Per-User Personal Dead Man's Switch (Auth Required)
// =============================================================================

// 1. Setup Personal DMS
router.post('/personal-dms/setup', authenticateToken, confirmSelfDestruct, async (req, res, next) => {
  try {
    const result = await NukeEngine.setupPersonalDMS(req.user.id, req.body || {}, {
      counts: req.confirmationCounts
    });
    const days = Number((req.body.heartbeat_interval_seconds / 86_400).toFixed(2));
    notePersonalSwitch(
      req,
      'NUKE_PERSONAL_SET',
      `Dead man's switch of ${req.user.username} turned on: ${days} day(s) without a check-in`
    );
    return res.status(200).json(await withTimerWarning(result, req.user.id));
  } catch (err) {
    next(err);
  }
});

// 2. Turn it off. A session alone must not take away what its owner set.
const confirmPersonalOff = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_SELF_DESTRUCT_REJECTED',
  what: "Dead man's switch not turned off",
  freshSignIn: true
});
router.post('/personal-dms/off', authenticateToken, confirmPersonalOff, async (req, res, next) => {
  try {
    if (await NukeEngine.turnOffPersonalDMS(req.user.id)) {
      notePersonalSwitch(req, 'NUKE_PERSONAL_OFF', `Dead man's switch of ${req.user.username} turned off`);
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
});

// 3. Heartbeat Reset
router.post('/personal-dms/heartbeat', authenticateToken, async (req, res, next) => {
  try {
    const result = await NukeEngine.heartbeatPersonalDMS(req.user.id, req.sessionAuthority?.sessionId);
    return res.status(200).json(result);
  } catch (err) {
    if (err.status === 404) {
      return res.status(404).json({ error: 'No Personal DMS configured' });
    }
    next(err);
  }
});

// 4. Personal DMS Status
router.get('/personal-dms/status', authenticateToken, async (req, res, next) => {
  try {
    return res.status(200).json(await personalStatusOf(req.user.id));
  } catch (err) {
    next(err);
  }
});

// =============================================================================
// TIER 2: Network Owner Dead Man's Switch (Super-Admin Only)
// =============================================================================

// 1. Setup Owner DMS
// It decides when everything is erased, or that it no longer is: a session alone must not.
const confirmSwitch = requireOwnPassword({
  field: 'password',
  status: 401,
  eventType: 'NUKE_SWITCH_REJECTED',
  what: "Dead man's switch of the platform not set"
});
router.post(
  '/owner-dms/setup',
  authenticateToken,
  requireRole('super-admin'),
  confirmSwitch,
  async (req, res, next) => {
    try {
      const result = await NukeEngine.setupOwnerDMS(req.user.id, req.body, { ipAddress: req.ip });
      return res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

router.post('/owner-dms/off', authenticateToken, requireRole('super-admin'), confirmSwitch, async (req, res, next) => {
  try {
    return res.status(200).json(await NukeEngine.turnOffOwnerDMS(req.user.id, { ipAddress: req.ip }));
  } catch (err) {
    next(err);
  }
});

// 2. Owner Heartbeat
router.post(
  '/owner-dms/heartbeat',
  authenticateToken,
  requireRole('super-admin'),
  ownerCheckInLimiter,
  async (req, res, next) => {
    try {
      const { passphrase } = req.body || {};

      if (!passphrase) {
        return res.status(401).json({ error: 'Invalid owner passphrase' });
      }

      const result = await NukeEngine.heartbeatOwnerDMS(req.user.id, passphrase);
      return res.status(200).json(result);
    } catch (err) {
      if (err.status === 401) {
        await auditRejection(
          req,
          'NUKE_CHECK_IN_REJECTED',
          'Check-in to the switch of the platform rejected: wrong passphrase'
        );
        return res.status(401).json({ error: 'Invalid owner passphrase' });
      }
      next(err);
    }
  }
);

// 3. Owner Status
router.get('/owner-dms/status', authenticateToken, requireRole('super-admin'), async (req, res, next) => {
  try {
    const status = await NukeEngine.getOwnerDMSStatus(req.user.id);
    // Without anybody who hears, the reminder before the deadline reaches no one, and that has to be known.
    return res.status(200).json({ ...status, reminder_heard: await AlertService.platformHears() });
  } catch (err) {
    next(err);
  }
});

// 4. Trigger Disaster Wipe (Super-Admin emergency test)
// The confirmation phrase, typed exactly, alongside the caller's own password.
//
// This endpoint destroys every node, every user and the entire audit ledger, and it
// did so on a POST with an empty body: a bearer token and the right role were the
// whole of it. A mistyped path during an unrelated sweep wiped a running staging
// deployment, which is the same request an accidental retry, a stale tab or a
// replayed curl would make.
//
// Two independent things are required now. The phrase cannot be produced by
// anything replaying an old request, and the password cannot be produced by a
// stolen access token alone.
const GLOBAL_WIPE_PHRASE = 'DESTROY EVERYTHING PERMANENTLY';

function requireWipePhrase(req, res, next) {
  if (req.body?.confirmation_phrase === GLOBAL_WIPE_PHRASE) return next();
  return res.status(400).json({
    error: 'confirmation_phrase does not match',
    required_phrase: GLOBAL_WIPE_PHRASE
  });
}
const confirmWipe = requireOwnPassword({
  field: 'password',
  status: 401,
  eventType: 'NUKE_WIPE_REJECTED',
  what: 'Global cascading wipe rejected'
});
router.post(
  '/owner-dms/trigger',
  authenticateToken,
  requireRole('super-admin'),
  requireWipePhrase,
  confirmWipe,
  async (req, res, next) => {
    try {
      // Written before the wipe runs, because the wipe clears the audit table and an
      // event recorded afterwards would be the only row in an otherwise empty ledger
      // with nothing to place it against.
      await logAuditEvent({
        eventType: 'NUKE_WIPE_EXECUTED',
        // Global cascading wipe: platform-wide, no single tenant.
        organizationId: null,
        severity: 'critical',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        message: 'Global cascading wipe authorised and starting',
        ipAddress: req.ip
      });

      const result = await NukeEngine.executeOwnerGlobalCascadingWipe(req.user.id);
      return res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

// =============================================================================
// WP-302: Governance & Crypto-Shredding (NeroNuke v2)
// =============================================================================
const {
  CryptoShreddingService,
  LegalHoldActiveError,
  DualAuthorizationRequiredError,
  GovernanceAccessError
} = require('../../services/CryptoShreddingService');

function requireGovernanceRole(...roles) {
  return async (req, res, next) => {
    try {
      await CryptoShreddingService.requireGovernanceRole(req.user.id, roles);
      next();
    } catch (err) {
      next(err);
    }
  };
}

// 1. Impose Legal Hold
router.post('/legal-hold', authenticateToken, requireGovernanceRole('owner', 'admin'), async (req, res, next) => {
  try {
    const { organization_id, reason } = req.body || {};
    if (!organization_id || !reason) {
      return res.status(400).json({ error: 'organization_id and reason are required' });
    }
    const hold = await CryptoShreddingService.imposeLegalHold(organization_id, reason, req.user.id);
    return res.status(201).json({ hold });
  } catch (err) {
    next(err);
  }
});

// 2. Release Legal Hold
router.delete('/legal-hold/:id', authenticateToken, requireGovernanceRole('owner'), async (req, res, next) => {
  try {
    const released = await CryptoShreddingService.releaseLegalHold(req.params.id, req.user.id);
    if (!released) {
      return res.status(404).json({ error: 'Governance target not found' });
    }
    return res.status(200).json({ success: true, released });
  } catch (err) {
    next(err);
  }
});

// 3. List Legal Holds
router.get('/legal-hold', authenticateToken, async (req, res, next) => {
  try {
    const holds = await CryptoShreddingService.listLegalHolds(req.user.id);
    return res.status(200).json({ legal_holds: holds });
  } catch (err) {
    next(err);
  }
});

const confirmErasure = requireOwnPassword({
  field: 'current_password',
  eventType: 'NUKE_AUTHORIZATION_REJECTED',
  what: 'Erasure neither requested nor approved',
  freshSignIn: true
});

// 4. Request Dual-Authorization Destruction
router.post(
  '/dual-auth/request',
  authenticateToken,
  requireGovernanceRole('owner', 'admin'),
  confirmErasure,
  async (req, res, next) => {
    try {
      const { target_type, target_id, comment } = req.body || {};
      if (!target_type || !target_id) {
        return res.status(400).json({ error: 'target_type and target_id are required' });
      }

      const auth = await CryptoShreddingService.requestDestruction({
        targetType: target_type,
        targetId: target_id,
        initiatorUserId: req.user.id,
        comment
      });

      return res.status(201).json({ authorization: auth });
    } catch (err) {
      if (err instanceof LegalHoldActiveError) {
        return res.status(403).json({ error: err.message, code: 'LEGAL_HOLD_ACTIVE' });
      }
      next(err);
    }
  }
);

// 5. Approve and Execute Dual-Authorization Destruction
router.post(
  '/dual-auth/approve/:id',
  authenticateToken,
  requireGovernanceRole('owner', 'admin'),
  confirmErasure,
  async (req, res, next) => {
    try {
      const { comment } = req.body || {};
      const result = await CryptoShreddingService.approveAndExecuteDestruction(req.params.id, req.user.id, comment);

      return res.status(200).json(result);
    } catch (err) {
      if (err instanceof DualAuthorizationRequiredError) {
        return res.status(403).json({ error: err.message, code: 'DUAL_AUTHORIZATION_REQUIRED' });
      }
      if (err instanceof LegalHoldActiveError) {
        return res.status(403).json({ error: err.message, code: 'LEGAL_HOLD_ACTIVE' });
      }
      // What has to be done first says so itself, and by whom.
      if (err.administrators) {
        return res.status(err.status).json({ error: err.message, code: err.code, administrators: err.administrators });
      }
      if (err instanceof GovernanceAccessError || err.status) return next(err);
      return res.status(400).json({ error: err.message });
    }
  }
);

// 6. List Dual-Authorization Requests
router.get('/dual-auth', authenticateToken, async (req, res, next) => {
  try {
    const authorizations = await CryptoShreddingService.listDestructionRequests(req.user.id);
    return res.status(200).json({ authorizations });
  } catch (err) {
    next(err);
  }
});

// 7. Reject / Cancel Dual-Authorization Request
router.post(
  '/dual-auth/reject/:id',
  authenticateToken,
  requireGovernanceRole('owner', 'admin'),
  async (req, res, next) => {
    try {
      const { comment } = req.body || {};
      const authorization = await CryptoShreddingService.rejectDestruction(
        req.params.id,
        req.user.id,
        comment || 'Rejected by administrator'
      );
      if (!authorization) {
        return res.status(404).json({ error: 'Governance target not found' });
      }
      return res.status(200).json({ success: true, authorization });
    } catch (err) {
      next(err);
    }
  }
);

// 8. Governance Overview Status (OpenAPI /nuke/status)
router.get('/status', authenticateToken, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const actor = await CryptoShreddingService.getGovernanceActor(req.user.id);
    const orgId = actor.organization_id;

    // Check active legal holds
    let holdsCount = 0;
    if (!actor.platform) {
      const hRes = await pool.query(
        'SELECT COUNT(*) FROM organization_legal_holds WHERE organization_id = $1 AND active = TRUE',
        [orgId]
      );
      holdsCount = parseInt(hRes.rows[0].count, 10);
    } else {
      const hRes = await pool.query('SELECT COUNT(*) FROM organization_legal_holds WHERE active = TRUE');
      holdsCount = parseInt(hRes.rows[0].count, 10);
    }

    // Check pending approvals
    const authorizations = await CryptoShreddingService.listDestructionRequests(req.user.id, { pendingOnly: true });
    const pendingApprovals = authorizations.map(
      ({ id, target_type, target_id, initiator_user_id, created_at, expires_at }) => ({
        id,
        target_type,
        target_id,
        proposed_by: initiator_user_id,
        created_at,
        expires_at
      })
    );

    // Key status: null when the server holds no key record, so the console says "not
    // measured" instead of claiming an active key it has never seen.
    let keyStatus = null;
    if (orgId) {
      const kRes = await pool.query('SELECT status FROM organization_keys WHERE organization_id = $1', [orgId]);
      if (kRes.rows.length > 0) {
        keyStatus = kRes.rows[0].status;
      }
    }

    const ownerArmed = Boolean(actor.platform) && (await NukeEngine.getOwnerDMSStatus()).configured;

    return res.status(200).json({
      armed: pendingApprovals.length > 0 || ownerArmed,
      legalHold: holdsCount > 0,
      legal_hold_active: holdsCount > 0,
      active_legal_holds: holdsCount,
      pending_authorizations: pendingApprovals.length,
      keys_status: keyStatus,
      owner_dms_armed: ownerArmed,
      pendingApprovals
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
