# ADR 0083: A port at the home router

- Status: accepted
- Date: 2026-12-26

## Context

A phone on a mobile network is behind a router that picks another port for every destination. A device at home, behind an
ordinary router, does not know that port and cannot let the phone in, so the two stay on a relay for good (ADR 0051). The
relay is a longer way, and it has a limit for each device. Whoever hosts a server at home has the same problem, and is told
to forward a port by hand.

Home routers can open a port for a computer that asks: with NAT-PMP (RFC 6886), or with UPnP.

## Decision

1. **Off for every device.** An administrator switches it on for one device, on its page. It is recorded in the audit log.
   Nothing is opened at a router without that.
2. **The page says what the router answered**: the open port and the protocol, or that it refused, with its code, or that
   nobody answered. The answer reaches the console as a state and numbers, never as text of the router.
3. **Only the node's own WireGuard port.** The console sends "yes" and no number, so nobody who controls it can open another
   port of the home. WireGuard answers nobody without a key.
4. **The port closes** when the switch goes off, when the node ends, when it is removed, held or in quarantine, and when its
   list of peers has become too old. A port that a busy router did not close is asked for again, less and less often, until its time is over. A node without power cannot close it: the router is asked for two hours at a time and
   closes it by itself. A router that knows only ports without an end (UPnP code 725), or that forgets the end it was asked for,
   is not used. A port that has become another computer's is left alone.
   A router that does not answer the question about its open ports may keep this one without an end, and nobody can tell.
5. **It comes back alone.** The node asks again every five minutes, at a change of network, and when the relays see it at
   another address. So a router that lost its power has the port again within five minutes. A node without an answer waits
   longer each time, up to an hour.
6. **Only the default gateway is believed and connected to**, and only when it and the computer have private addresses. The
   one packet that others in the home network see is UPnP's question who the router is, which goes to a multicast address. The addresses in a
   router's description are used only when they are on that router, redirections are not followed, and answers are short.
7. **The router is not believed about where the home is.** Its address is given to peers only while the relays see the node
   at the same one. A router behind another router names an address where nobody arrives.
8. **The computer has the last word.** With `SOVEREIGN_PORT_MAPPING=false` (`NERONET_APP_PORT_MAPPING` for the app) the node
   does not offer it, and the page does not show the switch. This is so from the start on Windows, whose firewall would stop
   what arrives, and for a node with a public address given by hand.

PCP (RFC 6887) is left out: it came after NAT-PMP, and the home routers that have it mostly answer NAT-PMP or UPnP too.

## Results

`scripts/dev/net-bench.py paths`, with miniupnpd 2.3.4 as the program of the router and a carrier that picks a random port
for each destination, 10 ms on each line:

| Home router | Before | After |
|---|---|---|
| does not open ports | relay | relay |
| NAT-PMP and UPnP | relay | direct after 2.6 to 4.4 s |
| UPnP only | relay | direct after 3.3 to 4.4 s |

On the same lines one TCP stream had 106 to 202 Mbit/s and a round trip of 83 ms over the relay, and 547 to 548 Mbit/s and
42 ms directly (three runs each).

## Consequences

- Not tried yet with a router of a real home or a real carrier.
- It is meant for a computer that stays at home: a laptop asks the router of every private network it joins.
- Whoever floods the open port can keep a phone on the relay, because packets of unknown senders are limited for all of them
  together.
- Two devices that are both on mobile networks stay on the relay.
- A node in a container network of its own asks the gateway of that network, where nobody answers. One that shares the
  network of its computer can ask.
- Without a relay that answers STUN the port is opened and not used: point 7 has nothing to compare with.
- Many routers have UPnP switched off, which the page says. Switching it on there lets every device at home open ports, and
  forwarding one port by hand gives NeroNet the same without that.
