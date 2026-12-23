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

## Why the connections are not all drawn

In a mesh almost every device reaches every other: a hundred devices make 4,950
pairs. The map draws the groups, and the connections of **one** device at a time.
Pick a stop and the panel shows the lines that leave it (`mesh/RouteMap.tsx`):

- **direct**: a full line that arrives;
- **through a gateway or relay**: the line enters an interchange and leaves from there;
- **allowed, not measured**: a thin line;
- **a device is off**: a dotted line;
- **blocked**: a line that ends at a barrier, before the device.

Each has its own drawing and its own words, so none depends on colour. A branch
lists six devices and then offers the others.

`mesh/routes.ts` decides the branches. A path is direct or relayed only when a
device reported it (`transport`, with the relay in `transport_relay_id`); a configured
preference (`mode`, `relay_id`) is never shown as a path. A device that uses the WireGuard app always
passes through the gateway that serves it, so it is drawn behind that gateway.
No other device is ever drawn as a step on the way, because ordinary devices do
not forward traffic for each other. While no measurement arrives, the counts of
direct and relayed paths show "—", not 0.

## Size

The map wraps to the width it has, so there is no zoom and nothing to drag. When
a line wraps, the names beside a turn face away from it and no line crosses a name.
Above 40 devices on a phone, 150 on a tablet and 300 on a desktop each line is
drawn as one stop with its count; opening it, or searching for a device, shows
its stops. Below 1280 pixels the panel opens under the map and is brought into view.

## Without seeing the map

- The map is one step in the tab order. The arrow keys, Home and End move between
  stops, Enter picks one, and closing the panel returns to the stop it came from.
- A stop says its name, kind and state, and "not reachable from here" when it carries
  a barrier. The branches are headed lists that say the state of each connection.
- "List" shows the same devices as a table, or as rows on a phone.

## Checks and limits

`routes.test.ts`, `TopologyRoute.test.tsx`, `TransitMap.test.tsx` and
`transitLayout.test.ts` cover the branches, the keyboard, the barrier, blocking and
unblocking a pair, hidden groups, and maps of 1 to 320 devices. They check the
display with made-up inventories, not a fleet of real tunnels.
