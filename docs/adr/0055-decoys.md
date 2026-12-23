# ADR 0055: Decoys, or doors nobody has a reason to open

- Status: Accepted
- Date: 2026-12-22

## Context

A program that gets into one device of a home network looks for the others: file shares,
remote desktops, databases. The access rules stop most of it and nobody hears about it.
The honeypot that existed (`cmd/sovereign-security-daemon`) listens on public ports and
leaves the addresses of the private network out on purpose, so it cannot see this.

## Decision

A **decoy** is a TCP port of a device where nothing is. Whoever tries it is reported to the
people who run the network, who can block the device with one button.

1. **No program behind it.** The node answers on the decrypted packet, without a socket and
   without remembering the connection: its sequence number is a keyed hash of it (a SYN
   cookie). There is no fake server to keep up to date or to break into. What the visitor
   sends is neither read nor kept.
2. **Looking is not using.** A connection that is opened and left alone is shown, without an
   alarm: programs that list the devices of a network do that. One that then sends something
   wanted what it believed to be there, and is an alarm in the console and a critical event
   in the audit trail. A device that does this on purpose, such as a scanner, can be excepted;
   nothing is kept about it.
3. **The source is certain.** WireGuard drops a packet whose source its sender does not own,
   so the device named is the device that did it. An exit or a subnet router may send from
   whole networks: what comes from an address that no device was given for itself does not
   meet the decoy and goes to the filter. The console believes the device with the decoy only
   about devices in its own network map, counts everything else in one line, and raises at
   most 20 alarms an hour for one decoy.
4. **An attempt has to arrive.** A node drops what its own policy does not allow before
   sending it, so on a network with rules nobody would hear of an attempt. The policy of a
   device that can already reach the one with the decoy therefore allows that one port, on
   the sender's side only. The device with the decoy still lets nobody in. No device appears
   in a network map because of a decoy, and a rule that drops the port wins.
5. **A real program always wins.** The node looks whether something listens on the port,
   before and every minute. If so it leaves the port alone and the page says so, and the
   allowance of point 4 is withdrawn.
6. **It warns, and does nothing else.** Blocking is a button. Nothing is sent back to the
   visitor beyond the end of its connection, and nothing is opened to the Internet.
7. **Attempts are forgotten after 90 days.** The event in the audit trail stays.

## Consequences

- A device with no way to reach the one with the decoy does not meet it.
- An intruder with full control of a device can read its policy and see a port that is
  allowed. It looks like any other allowed port.
- Programs that wait for the server to speak first, such as MySQL clients, count as looking.
- A program that starts on a decoy's port is cut off from the network for up to a minute.
- Phones hold no decoys: their tunnel belongs to the system. Nodes older than this do not
  either; the console offers only those that reported `decoy-v1`.
- A node with a decoy reads its packets through one more queue, as a gateway does. A node
  without one is unchanged.
- At most 16 decoys on a device, below port 32768: a system takes the ports above for its
  own connections. UDP has none.
- While the control plane is unreachable the node keeps up to 1024 attempts and reports
  them later. A restart loses them.
