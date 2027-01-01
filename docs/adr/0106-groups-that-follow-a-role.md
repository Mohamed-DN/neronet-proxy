# ADR 0106: Groups that follow a role, and several accesses at once

Status: accepted. 1 January 2027. Builds on [ADR 0082](0082-groups.md), [ADR 0089](0089-groups-from-neroid.md) and
[ADR 0053](0053-services.md).

## Context

Who may open a service was chosen one at a time, from one long list of people, groups and devices. An administrator thinks the other
way round, as in a database: who has "Home" may see the photos, who has "Games" may play, administrators see everything. Groups
already say this. What was missing was a way to choose several at once, in order, and a group for "all administrators" or "everybody
here" that nobody has to keep up to date.

## Decision

1. **A role that opens services is a group.** No second idea beside it, in NeroNet or in NeroID.
2. **Several at once.** `POST /services/:id/access` takes `{"access": [...]}`, 1 to 200, in one transaction: all of them or nobody. The
   refusal names the place in the list. Nobody can be in it twice. One alone is sent as before.
3. **Two groups of every organisation follow the roles** (migration 169). `admins` holds the members who are owner or administrator,
   `users` every member. They are never stored: the view that all rules and services read takes them from the memberships, so a role
   taken away closes at once. An account that is off counts for nothing, and an administrator of the platform who is no member is in
   neither.
4. **They are nobody's to change by hand:** no new name, no members, no tie to NeroID. They do not stand in a rule that blocks,
   because whoever loses the role would come out from behind it. "Nobody may, except them" is a service, or a rule that allows.
5. **A change of somebody's role is a change of what opens**, so it is treated as one:

| | Named before it is done | The policy tests | In the activity log |
|---|---|---|---|
| It gives: a higher role, a new member, back from a block | yes, and the answer carries a mark of exactly that | may refuse it | what opens |
| It takes: a lower role, a removal, a block, a deleted account | yes, where a role is changed | never refuse it | what closes |

   A test that has to reach something would otherwise keep a bad administrator in place. When one fails after such a change, the log
   and an alert say so. Only tests that this change made fail count: one that failed before holds nobody up.
6. **Where nobody is at the page** the same tests are asked:

| Who comes, or gets more | Where a test refuses it |
|---|---|
| a first sign-in with NeroID | a member instead of an administrator; where even that is refused, no account is made |
| a later sign-in or a renewal with a higher role | signed in with the role from before |
| an accepted invitation | as for a first sign-in; the invitation is not spent when nobody comes in |
| a role given back after survival mode | stays with the administrator who decides |

   An alert says why, once a day for the same thing. What an invitation will open is named when it is made.

## What the page shows of something hidden

A service in a hidden place is "items you can't see" to whoever may not know of it, and is not in the log or the alert at all. The same holds for a policy test about it: the page says
that a test one can't see would fail, and the log only that an owner has to look at it.

## Consequences

- Whoever may give the role of administrator may open what "Administrators" opens, now and later. This was true before, as they
  could write a rule; now it is said on the page.
- "All users" opens to everybody NeroID lets in for the first time. The page of the group and the setting of the connection say so.
- A change that gives holds the policy lock, one at a time with changes of rules. A sign-in that changes nothing does not wait.
- An older program reads the same view. It can delete a group that follows a role and is not in use; the newer one makes it again.
- The limit of 100 groups counts only those made by hand.
