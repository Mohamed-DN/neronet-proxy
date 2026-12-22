import type { AdmissionHold, MeshNode } from './types';

/**
 * Why a device waits outside the network (ADR 0045), or null. A held device is also stored
 * as quarantined; when an administrator blocked it on top of the hold, the block is what the
 * console shows, and the hold comes back into view once the block is lifted.
 */
export function holdOf(node: MeshNode): AdmissionHold | null {
  if (!node.admission_hold) return null;
  const reason = node.quarantine_reason;
  return reason && !reason.startsWith('admission:') ? null : node.admission_hold;
}

/** Devices somebody has to decide about. A refused one was decided. */
export const waitingDevices = (nodes: readonly MeshNode[]) =>
  nodes.filter((n) => {
    const hold = holdOf(n);
    return hold === 'pending_approval' || hold === 'key_expired';
  });

/** An older control plane does not know admission and sends no such field: then nothing about it is shown. */
export const knowsAdmission = (nodes: readonly MeshNode[]) => nodes.some((n) => n.admission_hold !== undefined);
