// What the console knows about why a device is blocked, in one place.
//
// A device is blocked (quarantined) in two ways: an administrator does it (the reason is
// theirs, or 'Manual security quarantine'), or the risk engine does it by itself and always
// writes AUTO_QUARANTINE_REASON. The column nodes.quarantine_reason is the only record of
// which, so the engine and the member-facing policy must share this one string.
const AUTO_QUARANTINE_REASON = 'Behavioral Risk Score > 75 (Impossible travel / network anomaly)';

// A device that waits for approval, or whose key ran out, is quarantined too (migration 070), but nobody judged
// it: it must not stop its owner from adding or removing devices. A refused device is an administrator's block.
const ADMISSION_WAIT_REASONS = ['admission:pending_approval', 'admission:key_expired'];
const NOT_A_JUDGEMENT = [AUTO_QUARANTINE_REASON, ...ADMISSION_WAIT_REASONS];
const MANUAL_QUARANTINE_REASON = 'Manual security quarantine';

// Same set of roles that verifyNodeAccess in routes/nodes.js treats as administrators.
const ADMIN_ROLES = ['super-admin', 'owner', 'admin', 'network_admin'];

function isAdministrator(user) {
  if (!user) return false;
  if (user.role === 'super-admin') return true;
  return ADMIN_ROLES.includes(user.org_role || user.role || 'member');
}

// A block an administrator put there (anything but the risk engine's own reason).
function isManualBlock(row) {
  return Boolean(row.is_quarantined) && !NOT_A_JUDGEMENT.includes(row.quarantine_reason);
}

// The reason a person gave for a block. The reasons the console itself writes decide what the owner may do, so
// nobody can type one of them.
function manualReason(given) {
  const reason = typeof given === 'string' ? given.trim() : '';
  if (!reason || reason === AUTO_QUARANTINE_REASON || reason.startsWith('admission:')) return MANUAL_QUARANTINE_REASON;
  return reason;
}

// The reason a person gave for revoking a device. The console's own reasons decide whether a key may come back, so
// nobody can type one of them.
function revocationReason(given) {
  const reason = typeof given === 'string' ? given.trim() : '';
  return !reason || /^(quarantine|app_suspended|admission):/i.test(reason) ? 'node_revoked' : reason;
}

module.exports = {
  revocationReason,
  AUTO_QUARANTINE_REASON,
  ADMISSION_WAIT_REASONS,
  NOT_A_JUDGEMENT,
  MANUAL_QUARANTINE_REASON,
  isAdministrator,
  isManualBlock,
  manualReason
};
