# ADR 0082: Groups of people and devices, for services and rules

Status: accepted. 26 December 2026. The first part of [ADR 0031](0031-device-groups-and-linked-networks.md), sections 1 and 2.
Builds on [ADR 0053](0053-services.md) and [ADR 0028](0028-competitor-feature-pairs.md).

## Context

Who may open a service is a list of people and devices, one list for each service. With ten services, a new phone or a new person
is ten changes, and one forgotten is a door left open or shut. Rules know addresses only. ADR 0031 asks for "one rule for the home
computers"; groups were to come from its permissions (ADR 0030), which do not exist yet.

## Decision

1. **A group has a name and members: people and devices.** A person stands for their devices: a phone they add tomorrow is in it,
   one that changes hands leaves it. There are no groups of groups.
2. **It is used in two places:** in the list of a service, next to people and devices and with an end like them, and as either
   end of a rule. A change of the group changes all of them at once. Somebody who is in a list by name and through a group gets in
   for as long as the longer of the two; taking the name out says which group still lets them in.
3. **It is worked out on the server.** Devices receive addresses as today; nothing changes in the node.
4. **An empty group never opens anything.** A rule that allows an empty group still counts as a rule that allows, so the open
   default does not come back.
5. **A group in use is not deleted.** The answer names what uses it. Taking a member out is always possible.
6. **Who:** whoever may write rules. Members cannot add themselves; who may edit rules can, as they can write a rule, and the
   trail shows it.
7. **A change made by somebody is a change of rules:** the same lock, judged by the policy tests before it is saved, in the audit
   trail with the names. The page says beforehand which device will reach, or no longer reach, which: whoever comes out of a
   blocking group reaches what it kept from them.
8. A rule for the whole platform names no group: groups belong to one organisation.

## A person means two different things

`DevicePersonService` errs towards "nobody", which is right for a list that lets in and wrong for a rule that keeps out. The
person who is kept out could leave the group by signing out, or by saying that others use the device too.

| The group is in | Devices that count for a person |
|---|---|
| a service, or a rule that allows | those that are surely theirs, as for a service (ADR 0053) |
| a rule that blocks | every one that may be theirs: also shared, signed out of, only added by them, or with a blocked account |

So a rule that blocks somebody who prepared the devices of others blocks those too. The preview shows it. A device that was put
into the group itself counts in both.

## Changes that nobody makes

A person adds a phone, a member leaves, a device is deleted, a session ends. These change a group with no administrator there, so
**the policy tests cannot refuse them**. "Run the tests" on the rules page tells, as it does for services. Each of these moves the
version of the rules in the database, by triggers, so that no writer can forget it. A member who leaves the organisation, or a
device that goes to another one, leaves the groups for good: the answer to the removal names those that a rule
blocks, because somebody invited again is in none of them.

Rules and members are read as they were at one moment, once for each map.

A transaction that moves a version holds the rows of both from then on, `acl` before `netmap` (`hold_mesh_versions`). The triggers move
them at the commit, and two writers with opposite orders would end in a deadlock.

## How a reader cannot take a group for a range

- `AclEngine.covers(rule, end, address)` is the one place that knows both. A test refuses a service that reads the range itself.
- A rule with a group has no range when it is read: asking for it throws, and a missing range is an error, never "everything".
- In the database a range stays beside the group, because an image from before groups can meet the new database when somebody
  starts it by hand. It is the safe one for the action, and a CHECK ties the three: with ACCEPT an address nobody ever gets
  (`100.64.0.0`), with DROP everything. **The old image then blocks more than it should, and lets in nobody through a group.**
  The same image cannot save the list of a service. An update that goes back by itself restores the database of before (ADR 0078).
- Foreign keys tie a use to the group together with its organisation.

## Hidden devices

Whoever may not see a hidden sub-network is told of its devices nowhere: not in the list, the counts, the limits, the preview, the
answer about uses ("something that you cannot see") or the audit trail. The page says to everybody, always, that devices of hidden
sub-networks are not shown.

The packet test on the rules page judges them for the root tier alone; for anybody else such an address is one that no device has. A
policy test is judged by what really happens, so whoever is below the root tier writes one only about addresses of things they see. A
test that the root tier wrote is read, with its result, by whoever reads the rules.

## Requests

Whoever has asked for a service and gets in by a group, or because everybody may, does not wait any more: the request counts as granted
from that moment (migration 144), whoever or whatever put them in.

## Limits

100 groups in an organisation, 200 members in a group, 500 devices when somebody is added. Devices that people add later are never
left out for the limit, and it does not hold for a group that NeroID fills ([ADR 0089](0089-groups-from-neroid.md)): a large organisation
has to watch that itself. Groups stay inside the sub-network boundary of ADR 0021.

A file server with spaces takes no groups in its list: who gets a space is approved one by one, with a size (ADR 0071).

Measured with 200 devices and 20 rules: the map of a node takes 19 ms with groups of 32 devices and 22 ms with the same ranges; with
everybody in both ends 26 ms and 34 ms.

## Not in this part

Exposure levels, links between networks, tags on enrolment, groups from the company's sign-in, and a person who may add only
their own devices. Each needs ADR 0030 or an answer of its own.
