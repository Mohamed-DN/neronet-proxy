# ADR 0086: Alerts on Telegram, with one's own bot

- Status: Accepted
- Date: 2026-12-26
- Builds on: [ADR 0056](0056-alerts-outside-the-console.md)

## Context

[ADR 0056](0056-alerts-outside-the-console.md) chose Web Push and not a chat, because whoever runs the chat can read what it carries. That is
still so. But many people have one place where they look, and it is Telegram; and some phones and browsers show no alerts at all.

## Decision

A second way beside the browser, off until somebody wants it, and the page says what Telegram learns.

1. **One bot for the server, their own.** Whoever runs the platform makes it with @BotFather and gives the server its token, with their
   password and a code; taking the bot away asks for the password too. The token is sealed with the server's own secret, as the identity for Web Push is, and never shown again.
   It stands in the address of every request to Telegram, so no error of such a request is passed on or logged as it is.
2. **Everybody links their own chat.** The page shows a link that opens the bot with a code: 128 random bits, kept as a hash, good once
   and for ten minutes. The page then shows the user name of the account that came, or that it has none, and apart
   from it the name, which anybody can choose, and only when the person says that it is theirs is
   the chat kept. Its number is sealed, the name forgotten. Private chats only. A person has one.
3. **The bot listens only then.** What was written to it is read while a page waits for a code, by one server at a time, and nothing
   but the code is looked at. There is no webhook, so nothing is opened to the Internet, and there are no commands.
4. **A linked chat is one more row in `alert_browsers`.** Who hears what, when it is told again, trials, turning off and what ends
   when somebody leaves are the same rules, in the same code.
5. **The same words** as in the browser, in the person's language, with the times in the zone where they linked the chat: no names, no addresses, no links. Below
   each stands that NeroNet never asks for a password there. Messages cannot be forwarded or copied.
6. **Only `api.telegram.org`** is spoken to, and no redirect is followed. Who blocks the bot is forgotten. A token that Telegram refuses is said
   in the settings; a new token of the same bot keeps the chats, another bot starts anew.

## One machine, ready for several

Everything is in the database. One server at a time reads the bot, by a lease in its row; the one that writes `alerts_told` tells, as
before. The token is sealed with the secret that all of them share. A pause that Telegram asks for is remembered by each server for itself.

## Not done

- The watch of [ADR 0085](0085-told-from-outside.md) does not use it. Telegram takes no message made ready beforehand, so the watch would have to hold the token.
- Groups. One person's removal would not end what the others in a group read.

## Consequences

- Telegram can read the alerts and knows when they come.
- Whoever has the token can write to the linked chats as the bot, until it is renewed at @BotFather. They learn nothing about the network.
- Another program may send with the same bot. If it reads what is written to it, or has a webhook, no chat can be linked meanwhile; the page
  says so.
- Somebody with alerts in the browser and on Telegram hears everything twice, and can turn one off.
- Tried with a stand-in for Telegram. Not tried yet with the real one.
