# ADR 0084: Keys for other programs

Status: accepted, 26 December 2026.
Builds on ADR 0053 (services), 0056 (alerts outside), 0073 (waking a computer).

## Context

People at home want a home automation program, a dashboard or a small script to know whether the NAS is connected, to wake it,
or to tell of an open alert. Until now such a program needed the password of an administrator, and with it everything.

What others do, from their public documents, read on 26 December 2026. Tailscale has about 20 kinds of permission, each with
a reading form; its tokens last up to 90 days, and the credentials that make them last until revoked. NetBird has a service
user with a role, whose token does all that the role may do.

## Decision

1. **A key is not a person.** It never passes `SessionAuthority` and never becomes `req.user`. It opens routes of its own
   under `/api/connect/v1` (`routes/connect.js`), in a router that knows four things and stands before everything that
   belongs to a browser: no CORS, no cookies, no body. No route of the console, of a node or of the portal takes a key, and
   a key sent there is not a failed sign-in of anybody. A test walks through every route the server has and sends one.
2. **A short, closed list of what it can do**, each by a tick, none ticked at first:
   - `devices`: id, name, kind, connected or not. No addresses, no owner, no time last seen.
   - `services`: id, name, whether it answers. Known only for things of a home network; else `null`, because nobody looks.
   - `alerts` (times always in ISO 8601, UTC): id, kind (`devices`, `services`, `disks`, `backups`), since when, about what. Nothing about sign-ins, people,
     or the switch that erases the platform.
   - `wake`: wake the one computer that was chosen when the key was made.
   There is no "everything", and what is added later is never given to an old key. Not in the list, on purpose: people,
   rules, groups, access to services, keys, settings, the log. A stolen key must not open a door.
3. **The key** is `nnk_` and 32 random bytes, shown once; the database keeps its SHA-256. The fixed start lets scanners of
   leaked secrets find it. It is sent in `Authorization: Bearer`. The log takes out every `Authorization` header and
   whatever begins with `nnk_`, in errors too. The page and the audit trail name a key by its id and its given name.
4. **It cannot be changed.** Who wants another tick makes another key. A key that reads can so never grow into one that acts.
5. **Making one asks** for the password of who makes it and, where the account has one, the second factor. Owners and
   administrators make them. Ending one asks nothing.
6. **It ends**: after 90 days unless chosen otherwise, a year at most, and that date never moves. An alert says so two weeks
   before, or in the last quarter of a shorter life.
7. **It ends with who made it**, who may have kept a copy. When that person is blocked, removed or loses the role, triggers
   in the database end their keys in the same transaction, so that no writer can forget it. Beside that, the query that finds
   a key asks each time whether its maker is active and still runs the organisation. A no of the
   shared sign-in (ADR 0069) to somebody who is no owner ends them too; a role that is only taken away there counts here at
   their next sign-in. The keys stay ended if the person comes back, nobody can take them over, and the answer to who removes the person names the keys that ended.
8. **Hidden sub-networks** are told to no key, judged at each request, whoever made it. What is hidden is left out whole, and
   no number tells that something is missing. The page says so.
9. **One answer**, 401 and the same words, for a key that is unknown, ended or too old and for one whose maker is gone.
   Over plain http the router refuses, and does not redirect.
10. **Limits**: 20 keys in an organisation, 60 requests a minute for each, six wakings in ten minutes, and 300 requests a
    minute from one address, counted before the key is looked for.
11. **What is recorded**: a key made or ended, a wrong password or code, and each waking. Of reading only the day of last use,
    on the page: a program that asks every minute would fill the log and draw a picture of who is at home.
12. **A promise to programs we do not write**: fields are only added; new kinds and states may appear, and a program must
    accept them; every item has an id that stays; `v1` lives at least a year after a `v2`. A test holds the answers.

### Waking without a visitor

ADR 0073 wakes a computer when somebody opens it, and its look wakes nothing. A program has nothing to open, so the answer to
the next heartbeat of the device beside that computer carries the port (`wake_ports`), for nodes that announce
`lan-wake-now-v1`. The node wakes what a visitor would: a thing its network map names, that it opens, and that somebody ticked
for waking. It takes up to 15 seconds, and one that is not fetched within 45 is forgotten. The order is handed out once: if that answer gets lost on its way,
nothing repeats it, and the program asks again. The hardware address stays on the
node, as before. A key whose computer was deleted, is hidden now or may no longer be woken answers as if there were none.

### After a restore

A backup holds keys that were ended after it was made. A restore with our own programs therefore ends every key
(`settle-db --restored`), and the guide says that new ones are needed. A copy of the whole machine that is put back, such as a
snapshot of a virtual machine, cannot be noticed: ended keys work again until their date. The guide says to look at the list
of keys then.

## What a stolen key gives

At worst, until its date: which devices are connected and, to who watches long enough, perhaps who is at home; and one
computer woken again and again. The page says the first beside the tick for devices.

## Not done

- **A key that works only from inside the network.** Behind some proxies the server sees the address of the proxy, and the
  check would then give false safety.
- Messages pushed to other programs, giving access by key, a ready-made plug-in for a home automation program.
- Tried with the tests alone: no real home automation program has used a key, and no real computer was woken by one.
