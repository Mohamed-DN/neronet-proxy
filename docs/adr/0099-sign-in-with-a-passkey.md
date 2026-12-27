# ADR 0099: Sign in with a passkey

- Status: Accepted
- Date: 2026-12-27

## Context

Whoever signs in to the console types a name, a password and, with an authenticator, six digits.
All three can be typed into a page that only looks like ours. A passkey is a key the phone or the
computer keeps and uses only for the address it was made for, after a finger, a face or the PIN of
the device: nothing to type, nothing to give away by mistake. Tailscale and the identity providers
used with NetBird offer it. [NeroID](0069-shared-sign-in.md) has its own; NeroNet must be as good
where it stands alone.

## Decision

1. **A passkey opens a session by itself.** The device must have checked the person (user
   verification is required, and checked in the signed answer), so having the device and being its
   person are both proven, and the code of the authenticator is not asked for.
2. **It opens the ordinary session and never more.** Whatever else a password of the account may
   open still needs that password. The password and the authenticator stay: a passkey is one more way in, and nobody can be locked
   out by losing it.
3. **Adding one needs the password again and, where the account needs one, a code of the
   authenticator.** A stolen session must not leave a key behind. An account that has no password
   here, or may only come in through the shared sign-in, can neither add nor use one. Whoever has a
   password that somebody else chose chooses their own first, and whoever still has to set up an
   authenticator does that first. An account has at most ten. A new one is an alert to the person.
4. **No name is asked for, and none is confirmed.** The sign-in page asks the device what it has.
   The server answers every key it does not take with the same words.
5. **A question is good once, for five minutes, in the browser that asked.** It is sealed in a
   cookie that page scripts cannot read, with a key of its own, so that no table grows with each
   visitor; what was used is written down in the transaction that opens the session or adds the
   key, in PostgreSQL, so it holds for several instances of the server too. A question for adding a
   key is not one for signing in, nor the other way round, and the one for adding counts only in the
   session that asked, while nothing about the account changed.
6. **The address counts exactly.** The key belongs to the whole host name of the console, never to
   the domain above it, and the signed answer must name an origin from `CORS_ORIGIN`. A page inside
   another page is refused. An address made of numbers cannot have passkeys: browsers do not allow it.
7. **What ends one.** The person removes it, and the sessions it opened end with it, except the one
   they do it in. The database itself deletes all passkeys of an account at every change of its
   password, also by a script on the server, when its authenticator is taken away, and when the
   account is revoked. Only the person's own change of password keeps them, because it says so in
   its transaction; the page then shows them again with the button to remove each, and "Sign out
   everywhere" says that they stay. A way to set a password that somebody adds later ends them
   without having to know of them. A blocked account is refused like with a password.
8. **A copied key is noticed.** Keys that count their uses must count up. One that does not is
   refused, and the log says so. It is not deleted: whoever holds the copy could otherwise lock the
   person out. Synced ones, such as those of iCloud or Google, do not count.
9. **Only the public half is stored**, with the name the person gave it, when it was made and last
   used, and whether it is synced between their devices. No statement of the maker of the device is
   asked for, and an answer that holds one with certificates is refused before anything reads it:
   the server follows no address in it.
10. **The formats are read by [SimpleWebAuthn](https://simplewebauthn.dev)** (MIT) and not by code
    of ours, on the server only. In the browser the few conversions are ours: its own functions for
    them are missing in browsers the console supports.
11. **The button is there only when it can help**: the browser has passkeys, and somebody has one for
    the console at this name.

## Several servers one day

Nothing is held in the memory of a process: the question is in the cookie, sealed with the secret
all instances share, and the used ones, the keys and the sessions are in PostgreSQL. A copy of the
database that lags behind could let one answer in twice; only the writing database opens sessions.

## Consequences

- The console needs https with a certificate the browser trusts, and a name. At an address of
  numbers the button is not shown.
- Somebody can be made to put a finger on a phone. Who fears that should not add one: the page says
  so behind its "i", to everybody in the same words.
- A passkey made at one name of the console does not work at another name of it.
- Approving an app, and other steps that ask for a code, still ask for the code.
