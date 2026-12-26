# ADR 0088: The devices of one person reach each other

Status: accepted. 26 December 2026. Builds on [ADR 0028](0028-competitor-feature-pairs.md), [ADR 0053](0053-services.md) and
[ADR 0082](0082-groups.md).

## Context

An organisation chooses what happens without a rule: everything passes, or nothing. With people who are not of the family in the
network "everything" is wrong. With "nothing" a person cannot open their computer from their phone until somebody writes a rule,
one for each person, and changes it with each device.

## Decision

1. **A switch of the organisation, off until an administrator turns it on.** The devices of one person then reach each other on every
   port. Those of different people do not, because of it.
2. **It stands after every rule.** Whatever a rule or a service blocks stays blocked, whatever its number. It is no rule that
   allows, so it does not close an open network either.
3. **A device takes part only after somebody confirmed it**: its person, with a code of their second factor at that moment, or an
   administrator. Being signed in on a device is not enough: it may be a shared one. Who has only a password asks an administrator.
   The switch has a value where only administrators confirm.
4. **What was confirmed is this key of this device for this person.** A key set anew, another person, nobody, another organisation,
   somebody else who signs in on it, and an app that was revoked end it. Except for the key, coming back does not bring it back. A
   block, a blocked account or a session that ran out takes it away for as long as it lasts. A device that replaces its key by itself has shown that it has both
   keys, and keeps it.
5. **A device that carries the traffic of others is only reached.** An exit, a gateway of store apps or a device that opens a home network sends
   packets of other people from its own address or through it.
6. **The person is told** on every way their alerts have when a device of theirs was confirmed, by whoever. **My devices** shows
   every device that takes part, also one an administrator named as theirs, and taking it back needs no code.
7. **Turning it on is shown before it is saved**: the devices with a tick each, those with somebody only signed in without one, and what
   changes. The open default can be closed in the same step, so that there is no moment with neither. The policy tests judge it.

## How

The rules are worked out in `AclEngine.listRules`, one for each person with two devices that take part. The maps of the nodes, the
simulator, the preview and the policy tests all read that list, and a test compares the four for every pair of devices.
Triggers move the version of the rules when a confirmation, a key, a role or a home network changes (migration 140), so the nodes hear of
it as fast as of a rule. Nothing changes in the node.

As with groups, a person who confirms a device changes what is open with no administrator there, and the policy tests cannot refuse
that. "Run the tests" tells.

## Not done

- The proof of a person who signs in with NeroID only. Until NeroNet can ask NeroID for a fresh second factor, an administrator confirms.
- "Not you?" signs out here. Asking NeroID for a fresh proof afterwards comes with the same work.

## Going back

An older server does not know the switch and goes on with the default policy, which this one sets to "nothing passes": devices of one person
stop reaching each other, and nothing opens. The database keeps what was confirmed.

## More than one server

Everything is in the database and nothing in the memory of one server, so several could work side by side.
