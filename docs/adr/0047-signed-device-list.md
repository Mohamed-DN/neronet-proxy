# ADR 0047: The owner signs the list of devices, and nodes check it

Status: accepted. 22 December 2026.

## Context

A node believes the control plane about who its peers are. Whoever takes over that server, or its database, can add a
device of their own to every node, exchange a peer's key for theirs and read what passes, or have an address answered
by another machine. Approval (ADR 0045) does not help: the server is what records it.

## Decision

The owner signs a list of the devices with a key that is never on the server: id, public key, overlay addresses,
subnets, and whether the device is an exit, a gateway or a profile device behind one. The signature is the same as on a
release (`pkg/sigbundle`: Ed25519 and ML-DSA-87, both required) under its own purpose, so neither can pass for the
other.

- `neronet-sign members` runs on the owner's computer. It reads what the console exports, shows what changes
  against the last signed list with the fingerprint of each key, and asks. Devices that are blocked or wait for approval
  are left out. The last list is the copy the tool keeps next to the key. The console returns one too, but it could
  return an old one, and a device taken off since would then pass as unchanged: the tool says when the two differ, and
  without its own copy it shows every device.
- The console stores the newest list and sends it, byte for byte, to nodes that announce `signed-membership-v1`. It
  cannot verify it and does not pretend to.
- A node obeys a list only when its operator gives it the owner's public key (`SOVEREIGN_MEMBERSHIP_KEYS`, a file). It
  takes everything out of a netmap that the list does not vouch for, before any of it reaches the tunnel: unknown
  devices, other keys, addresses and routes of others, exits that are not exits.
- The web pages of a device's door are on the list too, with the program behind each ([ADR 0064](0064-https-door.md)). The
  console leaves them off while a device that checks the list would not know them.
- So are the home addresses at which its services answer from outside, each with the port of the device that leads there
  ([ADR 0067](0067-home-address-from-outside.md)), under the same condition.
- A route may not cover the devices' own ranges, nor be wider than /8 (IPv4) or /16 (IPv6).
- A gateway that checks the list serves VLESS devices only with `SOVEREIGN_VLESS_DEST` set to the organisation's fallback
  server. Xray passes strangers on to that server, so the control plane must not be the one to choose it.
- A node keeps the newest list it verified and refuses one with a lower serial or for another organisation. The serial is
  the time of signing, or one more than the last if the clock is behind it. The organisation is the one in
  `SOVEREIGN_MEMBERSHIP_ORG`, otherwise that of the first list; set it when one key signs for several, or when a node moves.
- With no list the node has no peers. With `SOVEREIGN_MEMBERSHIP_MODE=warn` it only logs what it would refuse.

The key is given to each node by hand. Handing it out through the console would let the console choose it.

## It cannot lock the owner out

Nothing changes for a node without the setting. The console and its sign-in do not go through the overlay. On the
node itself, removing the setting and restarting ends the check. An owner who lost the key makes a new one and
gives it to the nodes; a file can hold the old and the new key during a change.

## What it does not do

- The server still decides the rules between listed devices, their names, which person a device stands for
  ([WHOIS.md](../WHOIS.md)), and which relays carry the traffic. It
  can leave devices out, and it can withhold a newer list: taking a device off is only certain once the nodes
  log the new serial. Revocation through the console works as before and is quicker.
- Only `sovereign-node` checks the list. The apps on phones and computers do not yet, so a server taken over could still
  add a peer to those. The nodes that check would not answer it.
- It does not help where the server holds the device's secret. A VLESS device proves itself with an id that is in the
  database: whoever has the database can enter as that device. And if the console made a WireGuard key pair for a
  device, the server had the private key at that moment. Devices that make their own key have neither problem.
- A key change (ADR 0046) takes a device off until the owner signs again. So keys are not replaced by age while there
  is a list or a node that checks one, and asking for one needs `sign_again: true`.
- A list is limited by the console's request size, 1 MB, which is several thousand devices.

## Measured

Two real nodes and a real console on one machine. With no list there was no traffic; it passed 10 s after the first
list was uploaded, stopped 15 s after a list without the other node, and stayed stopped when the database was given
the old list back, also after a restart, and when the peer's key was exchanged in the database.
