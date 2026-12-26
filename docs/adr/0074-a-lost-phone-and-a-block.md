# ADR 0074: A Lost Phone, and a Person Who Is Blocked

- Status: Accepted
- Date: 2026-12-25

## Context

Three everyday events had no way through the console. Somebody with a new phone could not replace their code app while
signed in. Somebody who had lost the phone and the recovery codes was out for good. And suspending an account ended its
sessions but left its devices in the network, which is not what anybody means by keeping a person out.

Each repair is also a way in for somebody else: a stolen session could replace the second factor, and an owner could use a
reset to take over an account.

## Decision

1. **Replacing one's own code app takes the password, with a code of the old app or an unused recovery code.** The new
   secret counts only after a code of the new app was typed. Then the old secret and the old recovery codes end, and so
   does every other session. The recovery code is spent when the setup begins, also if it is never finished.
2. **An owner may take away the app of a member**, with their own password and their own second factor, never for
   themselves, another owner or a platform administrator. Whoever was an owner in the last 24 hours still counts as one, so
   demoting them first does not help. No secret is shown to the owner. The password alone then opens
   nothing but the setup of a new app, whatever the policy says about second factors.
3. **For owners and platform administrators it is done on the server**, with `scripts/reset-authenticator.js`.
4. **The person is told.** Their card says who did it and when, and for a day the two do not count as two people where an
   action needs two, as with a password somebody chose for them (migration 105).
5. **A block takes everything in use, like a removal, in one transaction**: sessions, signed-in apps, devices, keys and
   invitations, file spaces. "Their" devices are those they use, whoever prepared them. What they prepared for somebody
   else and the machines others depend on pass to an owner and go on.
6. **Lifting a block gives back the sign-in and nothing else.** Devices wait for an approval, and a closed file space is
   opened on the file server. While the block lasts nobody can approve them: that would undo half of it, also by an
   administrator who may not lift it.
7. **A block is on the account.** So an organisation cannot block somebody who belongs to another one too, and cannot
   lift a block set by the platform. An administrator cannot lift one set by an owner. Removing the person and putting
   them back lifts neither.
8. **The timers of a person do not run while they are kept out**: the personal dead man's switch and a deletion they had
   scheduled. They could neither check in nor take it back. When the account opens again, whichever way, the interval
   starts anew and a deletion that was due waits for another week (migration 123).

## Consequences

- An owner who knows a member's password and takes away their app can become that member until the member notices. The
  record, the notice and the day of point 4 make it visible; they do not prevent it.
- A block holds the devices as they are. It does not stop an administrator from giving a held device to somebody else, nor
  anybody who knows a key that admits devices without approval.
- After an unblock the person is a member like any other: they may delete a device that waits and add it anew, as every
  member may. Whoever wants to go on checking their devices turns on the approval of new ones for everybody.
- Accounts suspended before this version keep the devices they had in the network. Suspending them once more, by the
  platform's administrator, stops those too.
- An administrator of an organisation can block a member but not reset their app.
- Whoever loses the last owner's phone and codes needs access to the server.
