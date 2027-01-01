# ADR 0097: Survival mode

Status: accepted for the server's part, switched off by default. 27 December 2026. Builds on
[ADR 0096](0096-a-relay-that-waits-for-home.md) and [ADR 0087](0087-telegram-from-outside.md).

## Context

While a server at home is dark, its devices go on with the map they have. Nobody can block a lost phone, and a device that got another
address is not found again. A second server with a copy of everything would solve that, and could also let in whom it likes.

## Decision

Three parts, each with keys of its own: this server, a small stand-in elsewhere, and a judge that says whose turn it is.

1. **The stand-in can only take away.** It never adds, widens or erases. The devices enforce that: they take from it only what is also in
   the last map of this server.
2. **The judge gives command with a signed grant** of an hour at most, with a number that only rises. One kind keeps the network going. The
   other, given after an administrator asked for it, also lets the stand-in block.
3. **The box.** Every five minutes, and soon after each change, the stand-in gets what it needs in two sealed parts, one for each kind of
   grant. Half of each key is at the judge. What goes in is named field by field in `StandInBox.js`. A device shows the stand-in a
   credential that counts nowhere else. After a person or a group was erased no older box stays there, and the halves are new.
   A code opens the page of the stand-in once. This server forgets all codes of a survival once it commands again, because it is not
   told which were used. While it has said nothing at all since then, the unused ones count in the next survival too: whoever
   ended one by mistake can still block. The message on Telegram says so, because a sheet that was lost counts on as well.
4. **After each start** this server asks the judge and the stand-in who commands before it answers anybody, for 60 seconds at most, also
   without internet.
5. **The list** of what was closed is applied here once, in one transaction with how far it was read. Without a grant of the second kind
   it closes nothing. While it is not read to its end nobody can be added, and command does not come back by itself. A list counts only for a number that the
   judge gave, also an empty one. What the stand-in closed stays closed there until this server has read it, also when a later list
   was read first. The first one that is not read stands in the database here, until it is read and over: the stand-in said that it
   ended, or that it stands in no more while command is here. After a start no box goes out before the judge has said which lists
   are not read. A list from before the judge was changed cannot be applied here. It stays closed there, the page says so, and a new
   key of the stand-in ends it.
6. **What a blocked person made here meanwhile waits**: devices, people, roles, rules, access. An administrator of the platform says yes
   to each. What cannot be stopped is listed. A person lifts what was closed, entry by entry; nothing lifts itself.
7. **After a restore** the list is read again from its start, and the higher number counts.

8. **Hidden groups.** The page of the stand-in shows no device in a hidden group. Whoever switches survival mode on is told so, in the
   same sentence for everybody: such a device cannot be blocked alone there, only with its person. Its key goes along with the person,
   without a name. A device learns of the list only the keys that it knows from its own map.
   Here the page and the log leave out what has to do with a device in a group that is hidden from the reader, without a count, a
   place in the list or a word that would show it. So the log has one entry for the person and one for each device.
9. **An end** that this server would act on by itself, of a key, a pass or an app sign-in, is in the box for each peer and each rule.
   The devices act on it. A key that is renewed by use has no end there.

10. **One reader for each bot.** The bot of this server is read by this server alone: neither the stand-in nor the judge ever has its
    token. The bot of the outside watch is read by the judge alone while survival mode is on, so a chat is linked with it before, or
    while it is off. While somebody else commands and the list is not read, this server leaves what is written to its bot at Telegram:
    it may be of somebody who was blocked there.

11. **The stand-in has a public certificate**, also where this server has a CA of its own: it is on another computer, whose name the
    world can see. Only the one request of the devices to the stand-in accepts the system's CAs beside the CA of this server; the
    console and the relays do not. What the stand-in answers counts by its signatures, so a forged certificate changes nothing of
    that and cannot replay an old answer. Whoever has one, and sits in between, does get the credential of a device. With it, and
    only while a stand-in runs, they read what this server had signed for that device with the addresses of its peers, can report
    false addresses for it, and can use up its messages. It opens no console and no tunnel. Switching the mode off and on again
    makes all credentials anew.

12. **The stand-in asks for its certificate itself** and renews it, also while it sleeps: the day home is dark is too late. The
    authority proves the one name it was given on the TLS port (TLS-ALPN-01), so nothing listens on port 80. Whoever runs it says yes
    to the authority's terms. A stranger's connection never makes it ask. Under 14 days its `-check` fails and the page here warns. The name
    stays in the public lists of certificates for ever, so it should say nothing.

13. **On a server that shares port 443** the router hands the stand-in's name over like the relay's. One nginx server sends the PROXY
    line to all its targets or to none, and a second server in between names itself as the caller. So the router connects from an
    address made of the caller: 203.0.113.7 comes from 127.0.113.7. The stand-in counts attempts and connections by it; callers whose
    addresses differ only in the first number share a count. All callers over IPv6 come from 127.0.0.2 and share the limits of that
    one address, so they can lock out only each other, and the public name has an IPv4 address only. Nobody comes from 127.0.0.1,
    which has only the limit for all together. `-accept-proxy` stays for other routers.

## What it costs

A message each minute to each of the two, and a box of the size of the maps of all devices. An administrator who was blocked on the
stand-in by mistake, and is the last one, comes back in with the command on the server.

When the line is back, home hears within a minute who was blocked meanwhile. Until then such a person can use a console session that is
still open, and `/wake` in Telegram. The block ends both.

## Limits

- A device closes for good only the keys that it knew. After a restore the server at home reads the list again, which closes the rest.

- A judge that lost everything signs with another key, and the server cannot take what was blocked under the former one: nobody
  vouches for it. The page names it, and it stays closed until the stand-in is replaced by one with a new key. The devices hear
  which keys were retired, and let go of what such a stand-in closed and the server never read. They do so once the last grant of
  the former judge is over, within an hour. A server loaded from a backup of before does not name the key, so nothing opens.
- Switching the mode off ends such blocks in the same way, and the page says so before. The devices go on hearing which keys were
  retired and what was unblocked, because they keep what the server had read for as long as a backup may be old.

## Not done

- Profile devices know no stand-in: they go on through their gateway.
- Not tried on Cloudflare, with the real Telegram, or from two places. Tried whole with the real server, judge, stand-in and four
  devices on one machine, and a make-believe Telegram: `scripts/dev/test-survival.py`.
