# ADR 0102: Bots for other programs

- Status: Accepted
- Date: 2026-12-27
- Builds on: [ADR 0084](0084-keys-for-other-programs.md), [ADR 0086](0086-alerts-on-telegram.md) and [ADR 0100](0100-the-bots-in-one-place.md)

## Context

A house has more that speaks than NeroNet: a program that watches services, a backup script, a printer. Each of them that writes to
Telegram holds the token of a bot, and the number of somebody's chat, in a file of its own. Whoever reads that file has the bot.

Others were looked at first. Apprise, ntfy and Gotify carry notices well, but know neither who runs an organisation nor how somebody links
their own chat, and two of them want an app of their own. So we take the form that programs already speak, and not the program: whatever
can post JSON can use this.

## Decision

1. **As many bots as people like, each for one organisation.** The two of today, of the server and of the device outside, stay in their
   tables and work as before. The code that sets, names, makes and links a bot works on a place, and a row of `bots` is one more place.
   One bot of Telegram is in one place only. At most 20 for an organisation.
   **Programs may write through the bot of the server instead**, which is what the page offers first: people want to talk to one bot and
   not to ten. Such a row of `bots` has a name and no token. Its messages go into the chat that the person linked with the server's bot,
   in a topic called by that name, with the name first in every message: a topic is no proof of who writes. The topic is made with the
   first message. Where Telegram has none, or it was deleted, the message stands in the chat as it is. Who adds the programs hears them; others
   who run the organisation ask for it with one button. That is kept when somebody links another chat with the server's bot.
2. **A bot has a kind that never changes**, from a closed list in the database: only `programs` now. A bot that tells can so never grow
   into one that acts, and one that acts will be decided about on its own.
3. **Who runs the platform** makes, replaces, names and removes a bot; all but the name asks for the own password and code, also removing.
   **Who runs the organisation** links their own chat, and nobody else hears the bot. Both are asked again in the transaction that writes.
4. **Who stops running the organisation loses the chat** and what waits for it, by triggers beside those that end their keys, in the
   same transaction. It is asked once more before each message, because a no of the shared sign-in can come without a change of a row.
5. **A program tells with a key** that has the ability `tell`, was made for one bot, and does nothing else. The database refuses a key that does both.
   The key ends with its bot, whoever deletes that. `POST /api/connect/v1/tell` takes `title` and `text`, or `message` or `msg`
   in place of `text`, and passes over the rest, so that Apprise (`json://`) and Uptime Kuma can send as they are. The answer is 202 and
   says nothing about who reads, also when it is nobody. This is the one route of the keys that reads a body: 64 kB, after the key.
6. **Nothing can speak as NeroNet.** The first line is ours and names the key. Every line of the program begins with `│`. All that breaks a
   line is made into a line break with that mark. Characters that nobody sees, that turn the direction around or that pile up on one letter go out, a row
   of spaces becomes one, and no more than one empty line stands in a row. Below it is the usual sentence about passwords. Keys that tell and bots cannot be
   called NeroNet, NeroFS or NeroID, also with letters of other alphabets that look the same.
7. **The text is plain.** No formatting is read from it and no preview is made. We mark it as one piece of code, because Telegram makes
   no address in there that can be tapped, and a program may pass on the words of strangers. **Addresses are replaced by "[link]"** unless who
   runs the platform allows them for that bot: a stolen key could otherwise send "sign in again here" into the chat that people trust. Names of
   a home network (`nas.local`) and of files stay.
8. **Taken means written down**, sealed with the key of the organisation, a row for each chat. A row is deleted once Telegram has it, or
   after a day. Until then it is tried again after half a minute, then after twice as long each time, at most a quarter of an hour. A chat reads in
   the order in which things were said: "down" never comes after "up". A text that Telegram will never take is dropped at once, or it would hold up the rest.
9. **Limits**: 30 messages an hour with a key, 120 through a bot (all that one organisation sends through the server's bot counts as one), 200 waiting for a bot and 1,000 in all. What is over is answered with
   429 and `Retry-After`.
10. **NeroNet's own alerts never wait behind this.** They have another loop, and Telegram's pauses are kept for each bot and chat.
    Through the server's bot they share the chat, so for one person only one message of all those programs is on its way at a time, a second
    apart, far from where Telegram asks for a pause.
    While a program's bot gets no answer, no connection to the database is held.
11. **Tokens, keys and texts are in no log, answer or audit event.** What the reader of the JSON says of a broken request is not passed on either: it quotes it.
    The audit trail holds the bots, the keys and the chats that come and go, not the messages.

## One machine, ready for several

1. *Only in memory?* The pause that Telegram asks for in a chat. Without it another server asks once more and is told again; the pauses
   of the queue are in the database. When Valkey does not answer, the hourly limits are counted by each server for itself, as all others
   are; those of the queue are in the database.
2. *Once?* A message is claimed by moving its next time on, passing over rows that another server holds, before it is sent. A server that stops in between
   has lost nothing: the message goes out half a minute later. One that stops after Telegram took it sends it a second time.
3. *Who am I?* Bots, keys and messages have random ids. The number of a row in the queue only says the order.
4. *A file?* None.
5. *Which clock?* The one of the database. After it was wrong by far, a time that lies further ahead than any pause counts as due.
6. *Two versions?* Migration 162 only adds, in tables of its own. A release before this one shows and sends nothing of it, lists the new keys and
   refuses them at every other route. It does not know that a bot stands in `bots`, so it would take the same one for the server.

## After a restore

The keys end, as all others do (ADR 0084). The bots and chats are there again as in the backup. Messages of the last day that were in it
are sent again.

## Consequences

- Whoever steals a key can write 30 messages an hour, under the name of that key, to those who linked themselves with its bot. When the key
  is ended, what was taken before is still sent; removing the bot ends that too.
- Whoever holds the token of the first bot can fetch the tokens of those made from it (ADR 0100). That is bearable for bots that only tell.
- A message that is told while nobody is linked is not kept for later.
- Characters that join other characters go out with the invisible ones, so a family drawn as one sign falls apart into its people.
- A message over 1,000 characters is refused and not cut. The program learns it, the person does not.
- Uptime Kuma and Apprise were not run against this, only the forms they document. Tried with a stand-in for Telegram, not with the real one:
  above all, whether each app of Telegram leaves addresses alone in a piece of code.
