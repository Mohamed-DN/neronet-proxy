# ADR 0089: A group filled from NeroID

Status: accepted. 26 December 2026. Builds on [ADR 0069](0069-shared-sign-in.md) and [ADR 0082](0082-groups.md).

## Context

Somebody from outside who may see one service is given that right in NeroID, the shared sign-in. Until now an administrator then had to
let them into the service here too, and to remember to take them out. A right that is taken back in one place and stays in the other
is the worst of the two.

## Decision

1. **An administrator ties an empty group here to one group there.** Its name there begins with `nero_neronet_open_`, on the host of the
   connected NeroID. Nothing else that NeroID says opens anything. Tying and letting go take what a change of the connection takes: a platform
   administrator, a session that began with a password here, and that password again.
2. **In only by a checked id_token**, at the sign-in, at connecting an account and at each renewal.
3. **Out by a token that no longer names the group, and by asking.** Every five minutes this server asks NeroID which of the people it
   knows are still in. The answer only takes away. A wrong or forged one closes, and never opens.
4. **What was said later wins**, by the clock of NeroID, which writes the time into tokens and answers alike. A "no" is kept, so a token
   made before the key was taken back does not let anybody in after it.
5. **Silence changes nothing for a day.** No answer, a refused secret, half an answer or one older than two minutes counts as silence.
   Administrators hear of it after an hour. After 24 hours these groups are closed, and the next good answer opens them again.
   A machine may start with a clock that is ahead. What was written then, more than two minutes in the future, counts for nothing
   once the clock is right again (migration 145), so it neither keeps anybody in nor hides the silence.
6. **It holds people only, gives no role, and nobody changes it by hand.** It cannot stand in a rule that blocks: whoever loses the key
   would get in.
7. **Turning the connection off, removing it or disconnecting a person empties it.** Coming back takes a new sign-in.
8. **Who is blocked in NeroID cannot use a password here either**, also when they are not signed in at that moment.

## The question

`POST {issuer}/still`, with the client id and secret as for the token endpoint, over the same checked connection:

```json
{ "groups": ["nero_neronet_open_photos@id.example"], "subs": ["..."] }
```

```json
{ "at": 1798285710, "active": ["..."], "in": { "nero_neronet_open_photos@id.example": ["..."] } }
```

NeroID takes at most 50 groups and 1,000 people in one question; this server asks for five groups at a time, so that an answer stays small. It names only people whom NeroID itself sent here, so neither side learns of anybody new.
Every group asked for has to be in the answer.

## How

The people stand in a table of their own, `provider_group_people` (migration 142), and one view puts them beside those of the other groups.
Services and rules read that view. Triggers move the version of the rules when somebody comes in or goes out, so the nodes hear of it
as fast as of a rule. Nothing changes in the node.

As with groups, no policy test can refuse a change that NeroID makes. "Run the tests" tells.

## Going back

An older server reads the table of the other members and finds these groups empty: nothing opens. A rule or a service that names one stays.

## More than one server

Everything is in the database. The one that marks the question as asked first asks it, the others go on. If it stops in the middle, the
next question comes five minutes later from any of them.
