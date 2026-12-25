# ADR 0072: TCP that does not collapse on radio lines and long queues

- Status: accepted
- Date: 2026-12-25

## Context

When a phone opens a service, the TCP connection ends in the node in front of the service. A node without a kernel
interface, such as the gateway's container, runs gVisor's TCP for that, with Reno as its congestion control. So the node decides
how fast the phone reads. Two properties of phone and home lines are bad for Reno:

- **They lose a packet now and then without being full.** Reno halves its window for each loss and wins it back one packet
  per round trip.
- **They hold packets in long queues.** Reno's first doubling fills the queue and then loses hundreds of packets at once.
  With a Linux receiver, the transfer then often stays slow for many seconds.

gVisor has Reno and CUBIC. CUBIC was not better in these conditions. BBR in Linux is, but it would need the connections in the
kernel, with a module and rights that a container does not have.

## Decision

A congestion control of our own, `measured`, in a copy of gVisor's TCP (`third_party/gvisor-tcp`). It is Reno with four changes:

1. It measures the rate at which data arrives and the shortest round trip. After a loss it goes back to what those say
   the line holds, never below what Reno would take. When more than 2 % is lost, it does what Reno does.
2. When a queue begins to grow, the first doubling slows down and then ends, as in HyStart++ (RFC 9406).
3. While no queue grows, it opens the window by a sixteenth to a quarter per round instead of one packet.
4. When its queue has stood for 3 seconds without a loss, it lets it run empty once.

It is used on every userspace stack of a node: the mesh interface, the exits, the home networks and the devices on
other access methods. It changes nothing on the wire, and only the end that sends needs it. A node with a kernel interface uses its
kernel's TCP, as before.

## Measured

**All of this is simulated**: one computer, a Linux receiver, a line made in software, 50 ms round trip, packets of 1280 bytes. Five runs
each, lowest to highest. "Photos" are 30 files of 300 kB, one after the other.

| Line | Reno, Mbit/s | measured, Mbit/s | Photos, Reno | Photos, measured |
|---|---|---|---|---|
| 100 Mbit/s, 0.1 % lost | 12 to 25 | 58 to 73 | 8.8 to 12.3 s | 3.2 to 3.5 s |
| 100 Mbit/s, 1 % lost | 2.5 to 4.1 | 11 to 25 | 26 to 28 s | 5.5 to 6.7 s |
| 40 Mbit/s, queue of 300 ms | 4.6 to 36 | 37 in all | 3.6 s | 3.6 s |
| 40 Mbit/s, queue of 100 ms, delay varies by 20 ms | 26 to 35 | 34 to 36 | 4.8 s | 4.8 s |
| 40 Mbit/s, queue of 10 ms | 16 to 23 | 17 to 24 | 11.7 to 12.5 s | 10.1 to 11.3 s |

Beside another transfer that began earlier, on 40 Mbit/s for 20 s: 8.7 Mbit/s beside `measured` and 8.7 beside Reno with a queue
of 300 ms, 7.1 beside CUBIC with one of 100 ms. Reno beside Reno got 16. A Reno transfer that began after a `measured` one got 17.7.
A newcomer thus does not push others aside, and has to wait longer for its own share. These are single runs.

## Consequences

- The real line has not been measured. A capture of an iPhone on 5G on 24 December showed no loss at all at about 40 Mbit/s, so
  the gain there may be small. Before a claim, the same photos have to be opened from a phone before and after.
- About 16,000 lines of gVisor are in the repository now and have to follow the module's version (PATCHES.md there).
- gVisor's own TCP stays linked beside it, which makes the node's program somewhat larger.
- With more transfers at once the shares are uneven for some seconds.
