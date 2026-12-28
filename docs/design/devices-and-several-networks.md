# Every device under its person, and several NeroNets seen together

Status: proposed, 28 December 2026. A design for later: nothing of it is built, and nothing is started before the owner says so.
It builds on [ADR 0031](../adr/0031-device-groups-and-linked-networks.md), whose links between networks it keeps, and on
[ADR 0030](../adr/0030-iam-permissions-roles-grants.md), [ADR 0061](../adr/0061-whole-home-networks.md),
[ADR 0069](../adr/0069-shared-sign-in.md) and [ADR 0088](../adr/0088-devices-of-one-person.md).

## What is wanted

1. Every device stands under the name of its person, also when that person never signed in to NeroNet.
2. One list says what is in the network: which device, whose, where, last seen, state.
3. Somebody with several NeroNets, one for each home, office or job, sees and manages their devices from one place.

## What is there today

Read in the code, not tried by running it.

| Wish | There | Missing |
|---|---|---|
| Person of a device | An owner or administrator names the person on the page of the device. An app that is signed in, or "only I use it" on a device with a store app, names one by itself | The person has to be an active member with an account. Somebody who was invited and has not accepted, or who will never sign in, cannot be named |
| List | **Devices** lists name, state, address, kind and location, with a search | The person is not in the list: it is one device at a time. No filter for devices without a person, no grouping by person |
| Several places in one NeroNet | Several whole home networks at once, even with equal addresses (ADR 0061); segments, groups and rules between them | Nothing says "this device belongs to that place" |
| Several organisations on one server | The API keeps them apart and lets a platform administrator read all | The console has no page for them and no way to change from one to another |
| Several servers | **Network peering** makes a signed code and accepts one after its fingerprint was compared | It is an agreement on paper: no list of devices is exchanged, no path is opened, nothing can be managed. The design of the paths is ADR 0031, section 4 and later, and was never built |

## First question: one NeroNet or several?

Several places do not need several NeroNets. One server can hold them all, with one list, one set of rules and one sign-in.

| | One NeroNet, several places | Several NeroNets |
|---|---|---|
| Fits | The same person or family decides everywhere | Somebody else decides there: an employer, a customer, a relative with their own server |
| If the server is off | Known devices keep their connections for a limited time; nothing can be changed anywhere | Only that network is affected |
| If the server is taken over | Every place is | That network, and what the others granted it |
| Work left | Small: part A and part B | Large: parts C, D and E |

**Recommendation:** one NeroNet for places with the same owner, and a NeroNet of its own only where another person decides or
where a break-in must not reach the rest. The console asks this question before it offers to connect two networks.

## Part A: a person without an account

- **A person can be entered with a name only**, on **Users**, marked "No account". No password, no address, no role, no sign-in.
- Devices are assigned to them as to anybody. Whoever adds a device is asked whose it is: a user, somebody new, or nobody
  (a server, a printer, a shared computer).
- **It is a label and opens nothing.** Services that ask whose a device is (`WHOIS.md`) hear "nobody", as today. Rules, groups,
  file spaces and "devices of one person" do not count it. Otherwise writing a name would hand out somebody's files.
- When the person gets an account, an administrator connects the two, sees the list of devices first and confirms it. Never by an
  equal name or address: those can be chosen by whoever makes the account.
- With NeroID the account is still made at the first sign-in there. NeroID does not send its list of people to NeroNet.

## Part B: one list of devices

- **Devices** gets the columns **User** and **Place**, a view grouped by user, and the filters "No user" and "Not seen for 30 days".
- A place is a name given to a device or taken from the home network that a device carries. It is for reading. Rules go on using
  segments and groups, so that moving a laptop from one place to another opens nothing.
- Several devices can be assigned in one step, with the change shown before it is saved.
- **Hidden segments stay out**, and nothing says that something is missing: no total that does not match, no empty group.
- **A person sees what administrators see of their devices**, on **My devices**: name, state, last seen, address, kind, location.
  Not what they open: NeroNet does not collect that for this list.

### Devices that are not in NeroNet

"Everything in the network" can also mean the television and the printer that never joined. This is another thing: it needs a device
in each home that looks around, it finds visitors' phones as well, and phones change their hardware address on purpose. Programs
such as NetAlertX do it well.

**Recommendation:** not to build it. If it is wanted, a second list, "Seen in the home network", filled by such a program with a key of
its own (ADR 0084), off until switched on, for one home at a time, and never mixed with devices that proved who they are by a key.

## Part C: several NeroNets seen together

### Three rights, never one

| Right | What it gives | Default |
|---|---|---|
| See | The list of the devices that network chose to show | Off |
| Manage | A closed list of actions on those devices | Off, each action with its own tick |
| Reach | Traffic between chosen devices, by the links of ADR 0031 | Off |

None includes another. Seeing opens no path, and a path does not let anybody manage. Each is given by the network that is seen,
managed or reached, in one direction, with an end date, and is taken back there by one person at once.

### How it works for the owner

1. In network A: **Network peering**, "Connect a network". A shows a code that works once, for ten minutes.
2. In network B an administrator enters it. Both pages show the same fingerprint, compared by eye or on the phone.
3. B says what A gets: which devices, which of the three rights, until when. A preview shows exactly what A will see.
4. A does the same for B, or gives nothing. Both confirm, with their password and second factor.
5. In A, **Devices** has a choice "All networks", and each row says which network it is in.

### No centre

- Each network keeps its own server, database, administrators and rules, and works fully when all the others are off.
- There is no master. Any network may be given the list of the others, so two can hold it and losing one machine loses no list.
- The list is asked for by the network that shows it, over https to the other server, signed by both and bound to the two keys. A
  server that only makes outgoing connections sends its list by itself in the same form.
- Each network's own list is the truth. The others hold a copy with its time. After five minutes of silence the page says
  "Not connected, as of 14:05" and never shows an old state as the present one. A copy is deleted when the right ends, or after 30 days of
  silence.
- Names stay as each network gives them. The same person in two networks is one row only if both use the same NeroID and both agree;
  otherwise the viewer may put them together on their own page, which changes nothing elsewhere. Never by equal names.

### What the list carries

Name, user's display name if that network ticked it, kind, state, last seen, name of the network. Not: keys, addresses on the Internet,
location, rules, segments, groups, services, risk, log. Devices of a hidden segment are never sent, and neither is a number that
gives them away; the page of the network that sends says so to its own administrators only.

### What can be managed

| Action | From another network |
|---|---|
| Block a device | Possible |
| Rename, assign the user | Possible, as a separate tick |
| Approve a waiting device, unblock | Possible, as a separate tick, with a fresh second factor at the network that asks |
| Rules, services, groups, roles, users, invitations, keys, settings, updates, backup, erasure | Never. Done on that network's own console |

A sends a signed order for one device, with a number and a time, usable once. B checks it against what B granted, carries it out itself,
writes it in its own log with the name of A and of the person there, and tells its administrators. A network that is off gets no
order later: the page says that it did not happen. An order can open nothing that B's own rules close.

### If one network is taken over

This is what the design is judged by. Whoever holds A gets the lists the others gave A and, where it was ticked, the few actions
above. They do not get a path, an account, a key, a rule or a file of any other network. Against misuse of what is left:

- every network limits the orders it takes in an hour, and more than a few blocks in a row stop and ring;
- B asks no trust in what A says about the second factor beyond what B ticked: approving and unblocking are off by default, and the
  page says why;
- "Disconnect all networks" is one button in each, needs nobody else's yes, and works with the others off;
- a right is never passed on: what B shows to A is not shown by A to C;
- each connection has its own pair of keys, so that one lost key ends one connection.

## Part D: paths between networks

As ADR 0031 decides: what one side offers and what the other accepts, only what both allow, at a gateway on each side, with translated
addresses. Two separate servers give out the same addresses, so this needs new work in the node and is the largest part.
Parts A to C do not wait for it.

## Part E: one device in several networks

Somebody who works in two networks may want one laptop in both. This is on the roadmap already ("several networks on one device") and
concerns the apps. A store app carries one connection at a time on most systems.

## How others do it

Read on 28 December 2026.

- **Tailscale** shares single devices with another network: the other side sees the device without its tags, groups and routes, and a shared
  device cannot start connections there ([sharing](https://tailscale.com/docs/features/sharing)). A computer is in one network at a time
  ([fast user switching](https://tailscale.com/docs/features/client/fast-user-switching)).
- **NetBird** has a portal for service providers who manage many customers: an existing customer grants the access, the provider
  changes from one to the other, and its people are marked as external in the customer's log. The guide describes no list over all of
  them ([portal](https://docs.netbird.io/manage/for-partners/msp-portal)). It exists only in its cloud
  ([comparison](https://docs.netbird.io/about-netbird/self-hosted-vs-cloud)).

Taken from them: the grant by whoever is managed, the mark in the log, the shared device that only answers. Different here: one list over
servers that belong to their owners, with no centre that holds them all.

## Order, once it is taken up

| Step | What | Size | Needs |
|---|---|---|---|
| 1 | Part B: user in the list, group by user, filters, several at once | S | - |
| 2 | Part A: people without an account | S to M | Step 1 |
| 3 | Places | S | Step 1 |
| 4 | Part C, see only | M | Security's look at the exchange between two servers |
| 5 | Part C, manage | M | Step 4 used for a while |
| 6 | Part D, paths | L | ADR 0031, a lab with two servers |

Pictures of the pages come before step 1 and before step 4. Until step 4 or 6 exists, the page **Network peering** should say that it
opens nothing yet.

S is days, M is one to three weeks, L is more, as in the [roadmap](../ROADMAP.md).

## What shows that it is right

- A person without an account is "nobody" for every service, rule and group, and a test asks each of them.
- Two servers in the lab: one is switched off, the other goes on and shows the time of its copy.
- A device in a hidden segment changes neither the list, nor a number, nor the size or time of an answer in a way that tells.
- A server that lies: orders without a grant, sent twice, too old, for a device that was not shown. All are refused and logged.
- After "Disconnect all networks" the next request of the other side is refused.

## Questions for the owner

| Question | Recommendation |
|---|---|
| One NeroNet with several places, or several? | One where the same person decides, several where somebody else does |
| Devices that never joined NeroNet, in the list too? | No; at most a second list from a program that does it already |
| Who may be given the list of all networks? | Two networks of one's own, so that one can be lost |
| May another network approve devices? | No at first: only seeing, then blocking |
| Do people's names go to the other networks? | Off, ticked for each network |
