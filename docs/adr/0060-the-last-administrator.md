# ADR 0060: The Last Administrator, and What a Removal Remembers

- Status: Accepted
- Date: 2026-12-23

## Context

A server without an administrator makes its first account again when it starts, with the password in its
configuration. That is right for an empty server and wrong for one in use: whoever can read an old configuration would
own it. An account can end in several ways: an administrator deletes it, its owner does, a timer the owner set does, or
the owner signs in with a duress password.

A removal must also hold afterwards. The person's identity provider still knows them, and the key in the server's
configuration is written to the database again at every start.

## Decision

1. **The last active platform administrator is never deleted or suspended.** An administrator, the owner of the account
   and a timer get a refusal that says so. A timer tries again, so it takes effect once there is another administrator;
   whoever sets one that would be refused today is told so. A locked administrator counts as the last one too, while no
   other is active.
2. **A duress password locks that account instead.** Refusing openly would betray the person who typed it. So the answer
   is that of a wrong password, their devices are revoked and removed, their sessions end, their own timers are taken
   back, and every password of the account stops working. The account itself stays, locked. Any other account is
   destroyed as before. The dead man's switch of the whole platform stays armed: it is meant for an administrator who can
   no longer check in.
3. **Only somebody with access to the server opens it again**, with `scripts/unlock-administrator.js`, which writes to
   the audit trail. The console offers nothing: whoever holds the person under duress may be looking at it. The same
   command lets in an administrator whose account is active and whose password was forgotten or chosen by somebody else.
   Every other way into the account ends with it, because that somebody may have left one. While another administrator is
   active it asks for `--anyway`: that one may be a second account of the same somebody.
4. **An owner who destroys their own account follows the rules of a deletion.** The only owner of an organisation other
   people use has to name another first. Exits, relays and gateways pass to another owner. Where nobody else is left in
   the organisation they are removed too.
5. **A deleted person stays out of the identity provider's reach.** A hash of their identity there is kept, and that
   sign-in is refused until an owner of the organisation lifts it.
6. **The bootstrap key belongs to the server.** It passes to another administrator with its state, so one that was
   revoked stays revoked.

## Consequences

- A removal remembers keys and identities, not people: somebody who copied a fleet token or a reusable key can enrol a
  new device. The administrator guide lists what to change.
- Somebody who searches the database can see that an account was locked and not destroyed.
- A backup from before a removal does not contain it. Check blocks and approvals after restoring one.
