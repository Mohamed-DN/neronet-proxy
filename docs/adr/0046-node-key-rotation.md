# ADR 0046: A node replaces its key and stays the same node

Status: accepted. 22 December 2026.

## Context

A node's key was made once and used for ever. If a copy was taken, from a backup or a disk image, nothing ended its
use except removing the node and enrolling it again under a new id and a new address, and with it every rule and
route that named the old ones. The node id is derived from the key, which made the two look inseparable.

## Decision

The id is the name a node was given when it enrolled. The key can change under it.

1. An administrator asks (`POST /api/nodes/{id}/rotate-key`), or the organisation sets an age
   (`device_key_rotation_days`, off unless set). The next heartbeat answers `rotate_key: true`, only to nodes that
   announce `key-rotation-v1`, so earlier versions are never asked.
2. The node makes the new key and stores it beside the old one, whole and synced to disk.
3. `POST /v4/control/rotate-key` carries the new key, the node's credential, and two proofs of possession for one
   nonce: the old key signs for the new one and the new key for the old one. A stolen credential alone, or a stolen
   key alone, cannot rotate.
4. In one transaction the control plane changes the key, retires the old one in `node_key_history`, tells the peers
   to drop it and revokes the node's credentials.
5. The node puts the new key in place and starts again inside the same process.

A retired key is refused for ever, also after its node is removed, with the code `key_rotated`. A trigger refuses it
on every other path that writes a node, such as adding a device in the console. That answer is
what makes a lost reply harmless: a node that finds its old key retired puts the stored new key in place. A
stored new key is always offered again and never overwritten, because the control plane may already have it.

Registration now finds a node by its whole key. It used to find it by the id, 64 bits of the key, so whoever made a
second key with the same first eight bytes would have been given the first node's credential.

## Not rotated

- Gateways of WireGuard profiles: their key is written in every profile they serve.
- Devices added in the console (ADR 0045), and nodes whose key file is mounted by itself into a container: such a file
  can be written but not replaced in one step, and a power cut in the middle would lose the key.
- Apps: their key lives in the system's key store and is tied to the sign-in; signing in again replaces it.

## Consequences

- The node is unreachable from the change until its peers fetch the new netmap, which is at most one heartbeat (15 s)
  plus the handshake. If the control plane goes down in between, the node waits for it: its peers would not know the key.
  With an age set, each node rotates in its own ten minutes of the day, not all at once; one that is always off then is
  asked at any time once it is a day late.
- A control plane restored from a backup older than a rotation does not know the new key. That node has to be
  enrolled again. Keeping the old private key for this case would undo what the rotation is for.
- After a rollback to a version without rotation, a node that replaced its key cannot register when it restarts: that
  version answers 500. Do not replace keys until the update has settled;
  after going back, enrol such nodes again.
- Rotation answers a copied key, not a thief who still has the machine or acts first: whoever holds the key and the
  credential can rotate as well. The real node is then refused with `key_rotated` and says so in its log.
