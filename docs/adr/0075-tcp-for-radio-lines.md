# ADR 0075: TCP that does not collapse on radio lines and long queues

- Status: accepted
- Date: 2026-12-25

## Context

When a phone opens a service, the TCP connection ends in the node in front of the service. A node without a kernel
interface, such as the gateway's container, runs gVisor's TCP for that, with Reno as its congestion control. So the node decides
how fast the phone reads. Two properties of phone and home lines are bad for Reno:

- **They lose a packet now and then without being full.** Reno halves its window for each loss and wins it back one packet
  per round trip.
- **They hold packets in long queues.** Reno's first doubling fills the queue and then loses hundreds of packets at once.
  With a Linux receiver, the transfer then often stayed slow for many seconds.

The second one turned out to be a defect in gVisor's recovery, not in Reno. When a transfer ends in a retransmission
timeout, after a silence or after many packets lost at once, the first acknowledgement of a packet sent again made RACK take
everything older for a new loss. The fast recovery that followed counted those lost packets as still on their way, so it had room
for about one packet per round trip, 0.2 to 0.4 Mbit/s, for as long as we watched.

gVisor has Reno and CUBIC. CUBIC was not better in these conditions. BBR in Linux is, but it would need the connections in the
kernel, with a module and rights that a container does not have.

## Decision

A congestion control of our own, `measured`, in a copy of gVisor's TCP (`third_party/gvisor-tcp`). It is Reno with five changes:

1. It measures the rate at which data arrives and the shortest round trip. After a loss it goes back to what those say
   the line holds, never below what Reno would take. When more than 2 % is lost, it does what Reno does.
2. When a queue begins to grow, the first doubling slows down and then ends, as in HyStart++ (RFC 9406).
3. While no queue grows, it opens the window by a sixteenth to a quarter per round instead of one packet.
4. When its queue has stood for 3 seconds without a loss, it lets it run empty once.
5. After it has made its window clearly smaller, it looks whether round trips became shorter. If not, the way itself is longer
   now, as when a phone leaves the Wi-Fi, or the queue is another transfer's, and this is the new shortest round trip.

The recovery is repaired for every congestion control (patches 6 to 8 in PATCHES.md): what RACK marked as lost does not
count as on its way, and after a timeout no fast recovery begins until all that was sent before it is acknowledged; it is all sent
again anyway. `measured` lowers its threshold once per silence, not at each timeout in it (RFC 5681, section 3.1).

It is used on every userspace stack of a node: the mesh interface, the exits, the home networks and the devices on
other access methods. It changes nothing on the wire, and only the end that sends needs it. A node with a kernel interface uses its
kernel's TCP, as before.

## Measured

**All of this is simulated**: one computer, a Linux receiver, a line made in software, 50 ms round trip, packets of 1280 bytes. Five runs
each, lowest to highest. "Photos" are 30 files of 300 kB, one after the other.

Both columns have the repaired recovery.

| Line | Reno, Mbit/s | measured, Mbit/s | Photos, Reno | Photos, measured |
|---|---|---|---|---|
| 100 Mbit/s, 0.1 % lost | 11 to 31 | 43 to 83 | 7.5 to 10.5 s | 3.4 to 4.0 s |
| 100 Mbit/s, 1 % lost | 2.5 to 5.2 | 11 to 27 | 27 to 32 s | 5.8 to 7.7 s |
| 40 Mbit/s, queue of 300 ms | 36 in all | 37 in all | 3.6 s | 3.6 s |
| 40 Mbit/s, queue of 100 ms, delay varies by 20 ms | 35 to 36 | 33 to 36 | 4.8 s | 4.8 s |
| 40 Mbit/s, queue of 10 ms | 27 to 31 | 32 to 34 | 12.1 to 12.6 s | 10.1 to 10.9 s |

With a queue of 300 ms, Reno loses about 900 packets to the full queue, `measured` none. Where the delay varies it is slightly slower.

**After an interruption**, 40 Mbit/s, queue of 100 ms. The speed in the 10 s after its beginning, five runs each; at most 30 are possible
after the silence. "Stopped" are the runs that stayed below 0.5 Mbit/s.

| What happens | gVisor's recovery | Repaired |
|---|---|---|
| Reno, 400 packets lost at once | 4 of 5 stopped | 34 to 38 Mbit/s |
| measured, 400 packets lost at once | 4 of 5 stopped | 35 to 38 Mbit/s |
| Reno, 2 s of silence | 1 of 5 stopped, else 22 to 25 Mbit/s | 25 to 27 Mbit/s |
| measured, 2 s of silence | 5 of 5 stopped | 26 Mbit/s |

**Beside another transfer**: Linux's own CUBIC on the same 40 Mbit/s for 20 s, one of the two a second earlier, three runs each. Ours / theirs in Mbit/s.

| Queue | measured second | measured first | Reno second | Reno first |
|---|---|---|---|---|
| 50 ms | 18 to 20 / 19 to 22 | 16 to 17 / 23 | 13 to 14 / 25 to 26 | 18 / 21 to 22 |
| 100 ms | 10 to 15 / 25 to 29 | 22 to 27 / 13 to 17 | 10 to 11 / 28 | 19 to 32 / 7 to 21 |
| 300 ms | 11 to 20 / 19 to 28 | 14 to 17 / 22 to 26 | 11 to 19 / 19 to 28 | 21 to 28 / 11 to 18 |

**For longer**: both transfers with gVisor's TCP on 20 Mbit/s for 75 s, the second 5 s later, the last 60 s counted. Single runs. The other
one / ours in Mbit/s; two Reno transfers get 8 to 10 each.

| Queue | Reno, then ours | ours, then Reno | CUBIC, then ours |
|---|---|---|---|
| 10 ms | 3.8 / 14.2 | 3.5 / 14.6 | 1.9 / 16.6 |
| 50 ms | 8.4 / 10.8 | 8.0 / 11.2 | 5.6 / 13.5 |
| 300 ms | 13.9 / 5.3 | 12.1 / 7.1 | 12.8 / 6.3 |

So it is **not even everywhere**. With a very short queue it takes three quarters or more, because it does not take a few lost packets for a
full line. That is the same property that makes it fast on radio lines. Going down to 7/8 or 3/4 of what was measured after a loss
changed this little (12 to 15 of 20) and cost up to half the speed at 1 % loss, so it was not done. With a long queue it takes
about a third.

**When the way becomes longer**, from 20 to 120 ms round trip after 5 s, on 20 Mbit/s, mean from 15 to 60 s, single runs:

| Lost | Reno | measured without change 5 | measured |
|---|---|---|---|
| nothing | 19 | 6 | 19 |
| 1 in 1000 | 6 | not measured in this run; 4 in the test | 18 |
| 1 in 300 | 3 | not measured | 15 |

## Consequences

- The real line has not been measured. A capture of an iPhone on 5G on 24 December showed no loss at all at about 40 Mbit/s, so
  the gain there may be small. Before a claim, the same photos have to be opened from a phone before and after.
- About 16,000 lines of gVisor are in the repository now and have to follow the module's version (PATCHES.md there).
- With more transfers at once the shares are uneven, sometimes for many seconds, and on lines with very short queues for good.
