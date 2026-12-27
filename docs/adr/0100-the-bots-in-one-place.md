# ADR 0100: The bots in one place, and the second made from the first

- Status: Accepted
- Date: 2026-12-27
- Builds on: [ADR 0086](0086-alerts-on-telegram.md) and [ADR 0087](0087-telegram-from-outside.md)

## Context

The server and the device outside each had a card in the settings with a bot in it. Nobody could tell from the page that there can be two, which
is which, or that a token pasted in the wrong card pushes the other bot out. The choice of the device outside also offered the gateway on the
server's own machine, which goes dark together with the server, under a name that nobody had given.

## Decision

1. **One page, one list.** "Notification channels", under the alerts: the bots, the device outside, the browsers. A bot has a name that people
   change, what it is for, one state and one next step. The rest is in its menu.
2. **A name** is ours and also goes to Telegram (`setMyName`). When Telegram does not take it, the name here stays and the page says so.
3. **The second bot can be made from the first.** Telegram lets a bot make others once its owner allows it at @BotFather (Bot API 9.6). The page
   opens the form in Telegram and the server fetches the token itself: nobody sees or copies it. The way by hand stays, for whoever does
   not want that and for the first bot, which only @BotFather makes.
   - Asked for with the password and a code, for ten minutes, for the watch that is chosen at that moment.
   - Only for the Telegram account that this person linked with the server's bot. What was waiting at Telegram before is thrown away, and
     one bot counts for one request.
   - Telegram's message does not say why it came, so the person confirms the name of the bot before anything changes.
   - The token then goes the way of one that was pasted: same bot, no other reader, not the bot of the other place.
4. **Another bot in a place that is taken** is asked about first, with both names, because every linked chat ends with it.
5. **Double alert**, off until somebody turns it on for themselves: when the first bot sends an alert, the second says that there is one. Never which.
   The device outside holds the token of the second, and whoever holds a token can read again, change and delete what the bot has written.
   The first bot is the one that counts: what becomes of the other neither holds it up nor has it sent again.
6. **A device beside the server is no watch.** Its heartbeat comes from a private address that the device itself has, so nothing lies between
   the two. Through the Internet or a proxy that never is so. It is left out of the list and refused, and a watch chosen earlier shows a warning.
   One in the same house behind another router is not found this way; for that the page names the devices that share a way out.
7. The device can be given its name in the same step.

## One machine, ready for several

All of it is in the database. One server at a time reads a bot, as before, and any of them can finish what another began.

## Going back

Migration 160 only adds. A release before this one shows the bots without names, makes none, and sends no second message. What is linked stays
linked in both directions.

## Consequences

- Whoever holds the token of the first bot can fetch the tokens of those made from it. The page says so when the first is removed. A bot that will ever
  carry out commands must not be made this way.
- Other products were looked at for this (Apprise, ntfy, Gotify): they pass messages on, and know neither people nor who may hear what.
- Tried with a stand-in for Telegram. Not tried yet with the real one.
