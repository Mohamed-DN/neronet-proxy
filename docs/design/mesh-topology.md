# The network map

The network page is a metro map. It is a drawing of what the API says, not a
decoration: every mark on it stands for a fact, and what nobody measured is
drawn as not measured.

| On the map              | It stands for                                                                    |
| ----------------------- | -------------------------------------------------------------------------------- |
| A coloured line         | A group: a sub-network, or a country or a role when the person groups by those   |
| A stop                  | A device, with the symbol of its state                                           |
| An interchange          | A gateway or exit                                                                |
| A yellow name           | The device the person picked                                                     |
| A barrier before a stop | The picked device does not reach that one: a rule, or one of the two is isolated |

## The connections

What someone wants from this page is who reaches whom, and by which way. How much
of that can be drawn depends on the number of devices:

- **2 to 16 devices: a circle line** (`charts/RingMap.tsx`). The devices are stops
  around a loop, each stretch of it in the colour of its group, and every
  connection crosses the inside. Up to 28 connections are drawn in full. With more,
  they stay in the background, except those a rule blocks, until a device is picked or
  under the pointer; then its own stand out. A connection can be opened by clicking it.
- **More than 16: lines** (`charts/TransitMap.tsx`). A hundred devices make 4,950
  pairs, so the map draws the groups. A picked device puts a barrier before the
  stops it does not reach and a relay's mark on those it reaches through one.
- **On a phone: the lines run down the page**, with each name whole beside its stop.
  With 2 to 16 devices the connections are arcs beside the line: all of them up to
  10, otherwise those of the picked device.

Picking a stop also opens the panel, with the lines that leave it (`mesh/RouteMap.tsx`).
The drawing of a connection is the same everywhere (`charts/ways.tsx`):

- **direct**: a full line that arrives;
- **through a gateway or relay**: the line passes an interchange;
- **allowed, not measured**: a thin line;
- **a device is off**: a dotted line;
- **blocked by a rule**: a line cut in the middle, with a barrier on each side;
- **a device is isolated**: a thin line that stops before that device.

The loop itself is not a connection: it says which devices belong together.

Each has its own drawing and its own words, so none depends on colour. A branch
lists six devices and then offers the others.

`mesh/routes.ts` decides the branches. A path is direct or relayed only when a
device reported it (`transport`, with the relay in `transport_relay_id`); a configured
preference (`mode`, `relay_id`) is never shown as a path. A device that uses the WireGuard app always
passes through the gateway that serves it, so it is drawn behind that gateway.
No other device is ever drawn as a step on the way, because ordinary devices do
not forward traffic for each other. While no measurement arrives, a sentence under
the map says so.

## The key

The states above the map are its key and its filter: each shows how many devices are
in it, and choosing one leaves only those in full ink. The key of the connections lists only the kinds that are there, and
counts those of the picked device while there is one.

## Size

The map wraps to the width it has, so there is no zoom and nothing to drag. When
a line wraps, the names beside a turn face away from it and no line crosses a name.
Above 40 devices on a phone, 150 on a tablet and 300 on a desktop each line is
drawn as one stop with its count; opening it, or searching for a device, shows
its stops. A line that takes more than one row is
divided into rows of like length. Below 1280 pixels the panel opens under the map. It is
brought into view, except with 2 to 16 devices: there the map shows the
answer, so it stays, and a bar with the device's name leads to the details.

## Without seeing the map

- The map is one step in the tab order. The arrow keys, Home and End move between
  stops, Enter picks one, and closing the panel returns to the stop it came from.
- A stop says its name, kind and state, and "not reachable from here" when it carries
  a barrier. The drawn connections are hidden from assistive technology, because the
  panel says the same in words. The branches are headed lists that say the state of each connection.
- "List" shows the same devices as a table, or as rows on a phone.

## Checks and limits

`routes.test.ts`, `TopologyRoute.test.tsx`, `TransitMap.test.tsx`,
`transitLayout.test.ts` and `ringLayout.test.ts` cover the branches, the drawn
connections, the keyboard, the barrier, blocking and unblocking a pair, hidden groups, and maps of 1 to 320 devices. They check the
display with made-up inventories, not a fleet of real tunnels.
