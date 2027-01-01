# ADR 0101: Emergency passwords and a person's own dead man's switch on a page

Status: accepted. 28 December 2026. Builds on [ADR 0056](0056-alerts-outside-the-console.md),
[ADR 0081](0081-the-switch-of-the-platform.md) and [ADR 0098](0098-hidden-groups-belong-to-opening-passwords.md).

## Context

The server had emergency passwords and a dead man's switch of a person's own, and no page offered them. The switch asked for a
passphrase that protected nothing its status did not already say, could not be turned off, and ran out on whoever simply forgot
that it was there.

## Decision

1. **Every ordinary session of the person sees the switch**, and can check in for them.
2. **Setting it and turning it off ask for the own password.** `POST /api/nuke/personal-dms/setup` takes the time between two
   check-ins, from one second to 3650 days; the page offers whole days. `POST /api/nuke/personal-dms/off` turns it off, and
   answers the same when there was none. Both leave a line in the log.
3. **No passphrase.** The column that held one stays, empty, so that a release before this one still runs.
4. **Signing in is a check-in:** with the own password, with the opening password, with a passkey, or through the shared sign-in, in the
   transaction that opens the session. With a second factor it counts once the code is given. A refreshed session, a request in
   the background and an API key do not count.
   The duress password does not count either, or whoever forces a person could keep the switch from ever running out. Nothing
   says so at the time: the page, the API and the reminder follow the date of that sign-in, and the deadline that acts goes on in
   a column of its own until the person signs in with their own or their opening password. The same holds for a check-in in that
   session and for a time set again with that password. The person is told beforehand, where they turn the switch on, in the same
   sentence for everybody. Turned off with the duress password it is really off, because an erasure by mistake cannot be undone.
   What is made with something that does not count does not count either: an ordinary or an opening password, a passkey, a
   connection to the shared sign-in, and the duress password itself where it becomes the ordinary one. Otherwise whoever forces
   a person would make one and postpone the time for ever. Each has a mark, which no answer, alert or log shows. It goes when
   the person makes a new one with something that counts, or chooses their own after an administrator gave them one. What
   decides is the password that confirms, not the session it is typed in: whoever knows the ordinary password can sign in with
   it anyway, and a person who signed in with the wrong one and then uses their own must not be erased for it.
5. **A reminder before it runs out** goes to that person's own alerts, and to nobody else: with a quarter of the time left, at
   most 7 days and at least 1 day before, once between two check-ins. Its words say only that the account needs a
   confirmation: an alert shows on a locked screen. The status says whether such a reminder can reach the person at all.
6. **The three emergency passwords have a card** under the person's own account: the unlock password, the duress password for
   owners and administrators, and the one that deletes the account. Each can always be set and removed, and neither the page nor
   the server says which are set. A segment is hidden, shown and shared on the page of the segments, only while the hidden ones
   are open; the button that opens them is there for everybody.
7. **What it does when it runs out does not change**, nor what is told about it to others.
8. **A person deletes their account at once or on a day** (1 January 2027, migration 171). Setting the day, changing it and calling it off
   ask for the own password, and each leaves a line in the log. As with the check-in the password decides: with one that does not
   count the page shows what was asked, and an earlier day goes on in a column of its own. An earlier day set with it acts. A session
   that counts shows the day that acts. The dialogs say so in one sentence, the same for everybody. Unlike the switch, calling it off
   with such a password is not real: a day was chosen by the person, and their own password puts it right at any time. Deleting at once
   with such a password is real. A server from before this one writes only the day that is shown: what it writes ends the other one.

Changing where the log is copied to (`POST`, `PUT` and `DELETE /api/audit/siem`) asks for the own password too.

## Consequences and limits

- Whoever has the console of a person open sees that the switch runs and can keep it from running out. The person is told so
  before they turn it on.
- Alerts can be turned on by owners and administrators only. Other people get no reminder.
- With a time of one day or less, the reminder comes right after each check-in, at most every ten minutes.
- A passkey counts as the person. Whoever makes them use their finger or face postpones the time.
- A program that signs in with a person's password counts as that person.

## Built for one machine, ready for several

1. **State only in memory?** None. The copy of the passphrase that each process kept is gone.
2. **A job that must run once?** No new one. The reminder is an alert like the others: one instance tells each.
3. **Who am I?** Nothing depends on it.
4. **A local file?** None.
5. **Which clock?** That of the database, for the deadline, the check-in and the reminder.
6. **Two versions at once?** The migrations empty one column, void what was marked before them and add six, which change
   nothing until the new release sets them. An older server knows neither the deadline that acts nor the marks. What it
   leaves of them would be old, and after a step forward an account could be deleted although its owner had been there. So
   each says what it belongs to. The deadline holds while the two times beside it are the ones this release wrote last: an
   older server changes one with each look at the switch, within a minute, and the other with each check-in. A mark holds
   while the password or the connection is the one that was marked. No log and no answer says that one was void.
   The price: a void deadline gives whoever forces the person one more period, and a password or connection made
   under force on a server before migration 166 counts from then on, until it is made anew. The other mistake deletes an
   account. A sign-in with a second factor begun on an older server does not count. An older server writes the emptied
   column again for a switch set through it, and what is made on it with the duress password counts.
