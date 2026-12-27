# ADR 0090: A pass for a visitor

Status: accepted. 27 December 2026. Builds on [ADR 0029](0029-device-apps-and-profile-gateway.md), [ADR 0053](0053-services.md) and
[ADR 0088](0088-devices-of-one-person.md).

## Context

Somebody visits and wants to print, or looks at the photos of a party for a week. Until now that took an account or a device added like
one's own. In an open network such a device reaches everything that no service closes, and it stays until somebody remembers it.

## Decision

1. **A pass is a device with a WireGuard profile, a few services and an end.** An owner or an administrator makes it with a name, 1 to
   20 services and a time from 15 minutes to 30 days. The visitor scans a code with the ordinary WireGuard app. No account, no app of ours.
2. **It reaches its services and nothing else, and nothing reaches it**, whatever the default of the organization is.
3. **A rule closes it, and no rule opens it.** Where an administrator closed the port of a service, the pass does not get through either.
   One that a rule or another subnet would keep from a chosen service is not made (`service_closed`, with the name of the service).
   A rule that allows something to the address of a pass has no effect: what it reaches was chosen when it was made.
4. **It belongs to nobody.** It is not part of "everybody" or of a group, has no person and is none of anybody's own devices. Who
   made it is written on it, and that is all that this name does, but for one thing: a group in a rule that blocks counts the devices its
   people added, so it blocks their passes too.
5. **Nothing about it changes but its name and its end.** No exit, no whole home network, no screen to share, no other gateway or way to
   connect, no other group of devices, no service on it. What asks for one of these is refused with `is_a_pass`. It can be blocked.
6. **It ends by itself, and there is no approval that brings it back.** While it runs, an administrator can give it another end, counted from
   that moment, or take it back at once. An end switches off nothing else, and does not depend on whether the keys of devices expire here.
7. **It goes with whoever made it.** Once that person does not run the organization any more, their passes are gone: removed, blocked,
   no administrator any more, or refused by the shared sign-in. The question is the one asked for the
   [keys for other programs](0084-keys-for-other-programs.md) (`runs_organisation`).
8. **At most 20 run at a time** in one organization.
9. **None where the devices are on a signed list** ([ADR 0047](0047-signed-device-list.md)): the server cannot put one on it.
   The list that is exported to be signed leaves passes out, and putting the first list here ends those that run.
10. **None at a gateway that would not end it by itself**, whatever way it came to serve the pass.

## How

A pass is a row of `nodes` with `pass_ends_at`, and one access to each service that ends at the same instant. The device, its accesses and the
new versions of the rules and the map are one transaction, which the policy tests judge.

`services/Passes.js` works out two rules for each pass, one that drops everything from it and one that drops everything to it.
`AclEngine.listRules` adds them behind what services let in and before every rule that somebody wrote. The maps of the nodes, the simulator, the
preview and the policy tests all read that list, and a test compares the four for every pair of devices in an open and in a closed
network. They are not in the list of rules on the page, because nobody wrote them.

Every five seconds, and once at a start before the first map is given out, each server looks for passes whose time is over or whose
maker does not run the organization any more. It refuses the key, removes the device with its accesses and moves the
versions, all in one transaction. Both versions of the end hold by themselves: with its accesses gone a pass reaches nothing, and
without the device its gateway has no peer. A gateway that says `pass-end-v1` also gets the end with the peer (`ends_at`, whole seconds, rounded down)
and holds to it by its own clock when this server does not answer. The devices with its services get the same end with their rules
([ADR 0091](0091-hours-of-an-access.md)).

An older gateway passes over a field that it does not know, and would go on letting the pass in while the server is off. So a pass is refused there (`gateway_too_old`), and no such gateway finds a pass in its map. That covers a gateway that goes
back to an older program, once the server answers it: until then it goes on with the map it has stored, for a day at most. And it covers one that becomes the default after another one was taken away. A pass stays with the gateway it was made for
while that is one, also when another becomes the default. After that the profile of the visitor leads nowhere, and the pass waits for its end.

The profile names only the addresses of the devices with the chosen services, and no name server. A visitor who sets the resolver of the
network by hand gets the names of what they may open.

## Not done

- A profile can be passed on. One key works in one place at a time, and whoever has it has the pass.
- Decoys on the gateway itself answer a pass as they answer everybody. That is wanted: whoever tries them is seen.
  So do those on a device with one of its services: the rules that close a pass do not count as one that an administrator wrote.
- Other services for a pass that runs. Take it back and make another.
- A rule that closes a service later closes it to the passes that are there, and the page of the service says so.

## Going back

An older server does not know that a pass reaches its services only. So the second key of a pass (the preshared one) is in a column of its own,
`pass_preshared_key`. An older server looks for it in the old one, finds none and tells no gateway about the device: the pass
reaches nothing. It stays in the list of devices, where it can be removed, and the newer server ends it when it comes back.
A restored backup can hold a pass that was taken back since, so a restore ends all of them (`settle-db --restored`).
The update of the guide goes back to the data of before, where there are no passes made since.

## More than one server

All of it is in the database. The sweep takes the lock that every new or removed device takes, so one server ends a pass and writes it into the
audit trail once.
