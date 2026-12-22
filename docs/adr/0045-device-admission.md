# ADR 0045: A device that joins with a key is approved by a person, and its key can expire

Status: accepted. 22 December 2026.

## Context

A pre-auth key was the whole of the decision to admit a device (ADR 0017). Whoever held one, whether it was read
from a chat, a shell history or an image, got a device on the network at once, and nobody was asked. A
device also stayed for ever: a laptop sold or lost two years ago was still a peer.

## Decision

### Approval

A device that joins with a pre-auth key is held (`nodes.admission_hold = 'pending_approval'`) until an owner,
administrator or network administrator of the organisation approves it. Administrators can make a key
`pre_approved` for automated installations, and an organisation can turn approval off. Devices admitted without
waiting: those enrolled before migration 070; an app that its owner signed in, because a person approved that
very installation with their second factor (ADR 0040); the fleet token and the bootstrap key, which the
operator wrote into the server's configuration.

A held device is a quarantined device, and a database trigger keeps it so. The alternative was a new condition
in every query that picks peers, policies, relays, exits and routes. There are more than twenty, and forgetting
one would let a held device in without any sign of it. With the trigger they all leave it out already, and none of
the four paths that lift a quarantine (three routes and the risk engine) can admit it. The two reasons are kept
apart: a block put on a held device outlives its approval, and lifting the block leaves the hold.

The device gets its address and credential when it registers. It is answered 403 with a code
(`awaiting_approval`, `device_key_expired`, `device_rejected`) and keeps asking, so approval needs nothing from it,
and devices of earlier versions work without an update.

What the administrator compares is the fingerprint of the key, 128 bits of SHA-256. The node id is 64 bits of the
key itself, too short to identify a device against someone who looks for a second key with the same id.

### Expiry

A key has a lifetime (180 days unless the organisation chooses otherwise) that starts again whenever the device
is heard from. Only a device silent for its whole lifetime expires. A device with a WireGuard
profile runs nothing of ours: the handshakes its gateway reports count as being heard from. An administrator can also set a fixed date,
which use does not move. An expired device is held like a new one: its key is not revoked, and its row
and address stay.

An expiry that locks the owner out is worse than none, so:

- the console and its sign-in do not go through the overlay, and any held device can be approved there;
- `scripts/device-admission.js` approves from the server when the console is out of reach;
- exit nodes, relays and gateways of WireGuard profiles never expire by silence; a gateway cannot be given a date;
- existing devices have no expiry;
- nothing expires by silence in the first hour after the control plane starts: after an outage or a restored
  backup every device looks silent;
- `SOVEREIGN_DEVICE_KEY_EXPIRY=off` stops expiry altogether.

## Consequences

- An installation that enrols with ordinary pre-auth keys and no person needs `pre_approved` keys.
- Devices added in the console, by hand or as WireGuard profiles, are created by a signed-in person and are not held.
  Their key is in a file that person carries around, so it is worth only what the profile is: `/register` gives no
  credential to it, and it cannot rotate. Only a device that enrolled itself comes back with its key alone.
- The devices of a person removed from the organisation wait for approval like new ones, and what the person could
  still use (sessions, apps, keys and invitations they made) ends with them. Exits, relays and gateways keep
  running and pass to an owner. Someone who is left without any organisation has their account suspended until
  they are added to one. A held device whose owner is gone passes to the administrator who approves it.
- Because leaving ends a person's sessions, an organisation can add by itself only an account that is not in use
  elsewhere. A platform administrator can add anyone, and leaving one of two organisations does not touch the other.
- A held device takes an overlay address. Keys are single-use unless an administrator says otherwise, which bounds it.
- After a rollback to an earlier version, held devices stay out: that version cannot lift the hold, and the script is
  gone. Two statements admit one by hand; without the second its peers never hear of it:

  ```sql
  UPDATE nodes SET admission_hold = NULL WHERE id = '...';
  UPDATE mesh_epochs SET epoch = epoch + 1 WHERE name IN ('acl', 'netmap');
  ```

- A control plane that has been taken over can still admit a device, except to nodes that check the owner's signed
  list (ADR 0047).
