# ADR 0103: Commands, and other bots, through the first bot

- Status: Accepted
- Date: 2026-12-28
- Builds on: [ADR 0073](0073-waking-a-computer-at-home.md), [ADR 0086](0086-alerts-on-telegram.md), [ADR 0100](0100-the-bots-in-one-place.md) and
  [ADR 0102](0102-bots-for-other-programs.md)

## Context

People want to talk to one bot, with everything else below it: the messages of their other bots arrive there, and there they ask how the
network is or wake a computer. ADR 0102 brought in programs that send with a key. Many programs know only how to send with a token of Telegram,
and have a bot already.

Telegram proves an account. It proves neither a phone nor a person, and it can read what a bot says and hears.

## Decision

1. **The bot of the server is the first one, and only passes on.** It has no rights of its own. The device outside goes on
   writing with its own bot, because it speaks when the server is silent.
2. **A closed list of commands.** `/status`, `/devices` and `/alerts` read, `/wake` wakes a computer, `/help` lists them and `/disable` ends them. A table of
   the database holds what may be read, another one the computers. Whatever else acts one day needs an approval in NeroNet, until it was decided
   about on its own.
3. **Nobody has a command by linking a chat.** Whoever runs an organisation allows it for themselves, on the page, with password and code: what may be read,
   each computer by its own tick, and until when, a year at most. No tick is the state after the update.
4. **They end at once, in the same transaction,** with the chat, the account, the role or the time, by triggers. The role is asked again
   with every message, for a no of the shared sign-in that changed no row.
5. **Waking asks first.** One button, for two minutes, once, for this chat and this message. The code in it has 128 random bits and only its hash is kept.
   A press by somebody else changes nothing. The order goes to the device beside the computer as a wake with a key does (ADR 0084).
6. **`/disable` is for everybody who is linked** and ends the commands of all. It only takes away. The others are told in their chats, and it is in the audit
   trail. It is never too late and never too often. Alerts go on.
7. **Late is not done.** What was written while no server read for two minutes is answered with "send it again", once a minute at most.
8. **Another bot is connected with a code, not with its token.** The person enters its username and lets it send the code to the first bot,
   anywhere in a message, within ten minutes. The page shows name and number for a last yes. From there only the number counts. Its messages go the way of those
   of a program with a key, with the same frame, limits and queue (ADR 0102), and may never be a command. Nothing answers a bot, so two of them
   cannot keep each other busy. One message counts once.
9. **What counts is what somebody writes themselves, in a private chat**: nothing forwarded, edited, sent through another bot or in the name of a channel.
   Whoever is not linked costs nothing and gets no answer.
10. **Nothing is opened to the Internet.** The server asks Telegram and holds the line for 25 seconds, only while somebody has commands or a bot is connected. One reader for
    everything: linking a chat, making a bot, commands. When another program goes on reading the same bot for two minutes, all commands end and people are told.
11. **Texts are in no log.** The audit trail says who allowed what, who ended it and what was woken.

## One machine, ready for several

1. *Only in memory?* When each person last wrote, and which chats are linked, for five seconds. Another server that takes over counts the minute anew.
   Questions, orders and their limits are in the database.
2. *Once?* One server reads, by a lease in the row of the bot. What it heard is acknowledged with the next read, so after a stop a message can come again: that of a bot
   counts by its number, a button by its code. A question to read is answered twice.
3. *Who am I?* Questions have random ids, bots and chats the numbers of Telegram.
4. *A file?* None.
5. *Which clock?* The one of the database. What is late counts by how long no server read, and not by the time in a message.
6. *Two versions?* Migration 164 only adds. A release before this one does not read by itself; what is written meanwhile gets no answer, and is late afterwards.

## After a restore

Commands and connections with other bots end: a backup may be older than the day on which somebody was refused. People allow them again on the page.

## Consequences

- Whoever holds the phone, or the Telegram account, can read what was ticked and wake those computers. The page says so, and asks for two-step verification.
- Whoever has the token of the first bot can read along and answer in its place. They cannot wake anything: that needs a button of ours in the chat of the
  person, and the reader ends when two of them read. A bot that manages the first one can fetch its token, and Telegram does not say whether there is one. The page says not
  to do that.
- The bot that is to ask whether the device outside takes over will not be one that the first bot manages.
- Both bots need Bot-to-Bot Communication Mode, set in @BotFather.
- Tried with a stand-in for Telegram, not with the real one.
