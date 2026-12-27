# ADR 0069: The shared sign-in of the Nero products

- Status: Accepted
- Date: 2026-12-24

## Context

NeroID is one place for people and access to every Nero product. Each product must also work without it. NeroNet could
already send people to an organisation's OpenID provider, with rules made for a provider somebody else runs: one refresh
token for each person, a default role, signing keys fetched whenever they change, and no way to connect an account that is
here already.

Providers now give refresh tokens that work once, and end the session when one is used twice. With one token for each person,
two devices of the same person spend each other's.

## Decision

1. **A sign-in at a provider belongs to one session.** Each keeps its own refresh token, sealed with the key of the
   organisation. One renewal of it runs at a time, on all instances together; the others wait for its result. The new token
   is stored before anybody is answered. This holds for every provider.
2. **A provider ends sessions, never accounts.** `invalid_grant` means that this session is over: it does not say why.
   Whoever has to lose the account, and with it their devices, is suspended or removed in NeroNet.
3. **A last yes counts for fifteen minutes.** The provider is asked at every renewal of the console session. If it cannot be
   asked, the session goes on until fifteen minutes after its last good answer, and no access token is made that lasts longer.
4. **The shared sign-in is a connection with stricter rules** (`strict`), one for each server, to one organisation, off until an
   administrator of the platform turns it on:
   - only `ES256`, only endpoints at the issuer's own origin, and only the signing keys that were stored when it was set up.
     Whoever sets it up compares their RFC 7638 thumbprints with what the server of the sign-in prints. A new key counts once
     an administrator has accepted it;
   - a group is needed: `nero_neronet_admin@<domain>` makes an administrator of the organisation, `nero_neronet_member@<domain>`
     a member. Nobody comes in without one. The groups are read again at every renewal and hold at once;
   - no group makes an owner or an administrator of the platform, and none takes that away;
   - sessions last a day at most.
5. **It has no say in itself.** Setting it up, accepting a key, turning it off and freeing somebody need a session that began
   with a password of this server, and that password again.
6. **An account that is here is connected by its owner**, signed in with their password, which is asked for again. The other
   side has to ask who they are too (`prompt=login`, checked by `auth_time`), so that nobody connects the person who left
   their session open in that browser. Never by the same address or name.
7. **A connected person comes in through the shared sign-in only**, unless the administrator allows their password here as
   well: a block there would otherwise not close this way. An owner and an administrator of the platform always keep their
   password, so that NeroNet opens when the sign-in is away. This holds for sessions too: one that began with the password
   gets no new token while the password is closed. A no of the shared sign-in to one account holds on when the connection is
   turned off: an administrator who wants that person in disconnects them. Removing the connection forgets every no, and the
   page says how many people that lets back in with their password.
8. **Disconnecting gives back the role from before**, if that was the lower one, and ends the sessions that came through it.
   Removing the whole connection does the same for everybody at once. An account that the shared sign-in made has no role
   from before: given a password and disconnected, it keeps the role it has at that moment. The administrator who does that
   can change it in the same list. Whoever may come in only through the shared sign-in needs its yes at that moment to
   disconnect themselves, so a block cannot be left that way. Until they are blocked, they can leave.
9. **For an erasure, which takes two people**, a new connection starts the day of waiting for that person, and a change of
   the provider or its keys for everybody who can come in through it. Somebody without a password here does not count as
   another administrator when the last one is to be removed.
10. **Fresh means that the provider says so.** Where somebody without a password here has to have signed in just now, the
    `auth_time` of the shared sign-in decides. Without that claim it is unknown when they were last asked, and unknown is
    not fresh: they are told to sign in again.

11. **Whoever comes for the first time is asked first** (added on 26 December 2026). An account made at once would be a second, empty one for
    somebody who has one here, and theirs could not be connected any more. So while anybody here has a password and is not connected,
    nothing is made: the page says that it is the first time. They sign in with their password and connect the two, or say
    that they are new. Somebody new is called as in NeroID (`preferred_username`), or by the first part of their
    address, while that is free; a name differs from
    another by more than capital letters.
12. **An open page renews from the tenth minute**, again every minute while this server does not answer, and sooner when the server says that the last
    yes is about to run out. A short restart of the provider does not end
    the session of a page that is open.
13. **A link from NeroID may start the sign-in by itself** (added on 26 December 2026): `/entra?a=me` opens **My devices**, `/entra?a=dispositivo`
    the page that adds a device. These two words are all it understands; anything else is the ordinary sign-in page. The address names no
    person and holds no code, so whoever comes in is whoever NeroID knows in that browser. With a session open it starts nothing and goes to
    the page. It leaves for NeroID once in each tab, so that a refusal there cannot go round for ever. The pages that add a device
    say whose it becomes; "Not you?" signs out here and makes NeroID ask who it is.

## Consequences

- A person who is blocked at the shared sign-in loses the console within fifteen minutes. Their devices stay in the network
  until they are suspended or removed here, and an app that was approved stays signed in.
- An account that was disconnected and is then suspended or removed here is not known by its shared sign-in any more. The same
  person can come in from there as somebody new for as long as they have the group: take the group away as well.
- With an ordinary provider too, `invalid_grant` no longer suspends the account. Everybody who comes in through a provider
  signs in once more after the update.
- If an instance stops between the provider's answer and storing it, that session ends and the person signs in again.
- Second factors of NeroNet are still asked for as the server's policy says.
- Removing the connection leaves people who have no password here without a way in. The server refuses that until the
  administrator confirms it. Turning it off can be undone.

Tested against a stand-in that answers as the real one was measured to, and once by hand against NeroID with Kanidm 1.12.4
and a simulated passkey. Not tested: the real server, a real phone, more than one instance under load.
