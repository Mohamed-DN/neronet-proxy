# ADR 0087: The alert from outside, on Telegram too

- Status: Accepted
- Date: 2026-12-26
- Builds on: [ADR 0085](0085-told-from-outside.md) and [ADR 0086](0086-alerts-on-telegram.md)

## Context

The device outside that tells when the server is silent (the watch) reached browsers only. Who has all alerts on Telegram missed the one that matters
most when a house has no power. Web Push lets the server make a message beforehand that the watch cannot read or change. Telegram has
nothing like that: whoever writes needs the token of the bot, and the token is the bot.

## Decision

1. **A second bot, for the watch alone.** The bot of the server never leaves the server. The page refuses the same bot at both places, by
   the number in its token, whichever comes first.
2. **Asked for apart.** Choosing the watch gives it no bot. A second step does, with the password and a code, and says that whoever gets
   into that device can write with it. The steps ask for a name that says where it writes from, so that people can tell the two apart.
3. **The token belongs to that choice of the watch.** Another device, or the same one chosen again, does not get it. Turned off,
   blocked or changed hands, the watch gets no more of it, and forgets what it had with its next heartbeat. A stolen one does not, so the page says how to make the old token
   worthless at @BotFather. The chats wait for a new token of the same bot, and go with the watch when it is turned off.
4. **The server listens, the watch only writes.** Chats are linked as in ADR 0086, with the server hearing the code by that second bot. The
   watch asks Telegram for nothing.
5. **Who is told is looked up each time** the watch gets its messages: whoever runs the platform now. The rest is as for browsers: the
   same calm, retries, kept addresses, trial and quiet before an update. Together 20 messages at most, 10 of them chats.
6. **Where it may write** is in the node itself: `api.telegram.org`, at the public addresses it kept, no redirect, no proxy, and only `sendMessage`
   to a private chat. The token lies in the file of ADR 0085, for its owner only. It stands in the address of each request, so no
   error is passed on with its address, on either side.
7. **A dead token is noticed before it matters.** The server asks Telegram every six hours, and before each trial, whether the token is
   still good. If not, the page says so and the chats count as nobody.
8. **Only a node that announces `server-watch-telegram-v1`** is sent a token.

## One machine, ready for several

All of it is in the database, in tables of its own. Every server can answer the watch, and one at a time reads the bot. The question
every six hours is asked by each server, which costs nothing.

## Going back

A release before this one does not know the tables, gives the watch no bot and shows none. The browsers are told as before. If a watch
was chosen there, the choice is another one, and the old bot is not passed on when this release returns.

## Consequences

- Whoever controls the watch, or ends the encryption in front of the server, can read this token and write to the linked chats as that bot.
  They learn the numbers of those chats, and nothing about the network.
- Telegram learns the address of the watch and when home is silent. In the browser nobody can read the message, so that stays the way
  which the page names first.
- Tried with a stand-in for Telegram. Not tried yet with the real one.
