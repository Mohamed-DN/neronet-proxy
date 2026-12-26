# ADR 0056: Alerts outside the console

- Status: Accepted
- Date: 2026-12-23

## Context

A decoy that was touched, a device or a person that waits and a gateway that is down are
shown in the console, which nobody has open at night. The channel that carries an alert to a
phone belongs to somebody else, and the people NeroNet is for do not want that somebody to
learn about their network.

## Decision

An administrator turns alerts on in a browser, with one button. They arrive with **Web Push**,
the standard every current browser has, also with the console closed.

1. **Web Push, before e-mail and chat services.** It needs no account, no password of a mail
   server and no other app. The message is encrypted to the browser (RFC 8291); e-mail and
   chat bots would let their provider read it. It is written here with Node's own
   cryptography and tested with the example in the standard, so there is no new dependency.
2. **What the maker of the browser sees**: the server's address, that it sent something, and
   when. Not what: every message has the same size. The contact address the standard asks for
   is that of the NeroNet project, not of the server or its owner.
3. **No names.** An alert says what kind of thing happened and how many times. It is read on
   a locked screen, by whoever is near. For the same reason nothing about a device in a hidden
   compartment raises one, for anybody, also not for people who may see it in the console.
4. **What there is to tell is read from the tables that hold it** every 10 seconds, not
   announced by the code that writes them. Nothing can be forgotten when another way to cause
   it is added, and an alert ends when its reason does. The instance that writes a subject in
   `alerts_told` is the one that tells it, so several instances tell it once.
5. **Only what somebody has to act on.** A decoy that was used and not one that was only
   looked at (ADR 0055); a device or a request that waits, also one for a file space (ADR 0071); and silence of a device others go
   through: a gateway, an exit, a subnet router. Laptops are switched off all day. A device
   that comes and goes rings once in an hour, and again after the hour if it is gone then. After a
   start of the server silence counts only when devices have had time to report. Added later: a new
   administrator, or one whose password another person chose. After a day they count as the second
   person of an erasure, so every other owner and administrator hears of it, also one who runs an
   organisation without a role on the platform, and not the one it is about. Whoever runs the platform
   hears it of every organisation, because in one with a single owner nobody else could. Such an
   alert comes at most every ten minutes for one organisation, with how many people it is about:
   somebody who switches a role back and forth must not be able to drown the others. Who gets the
   role and loses it again within those ten minutes is not told of; the audit trail has both.
   The one whose password another person chose is told in their own browsers, and by a note on
   every page after they sign in, for whoever has no alerts. The note is there from the start for an
   account that an administrator made with a password. It goes when they choose their own.
6. **Who hears it is decided when it is sent.** Somebody who is suspended, is no longer an
   administrator or left the organisation hears nothing more. Somebody who was an administrator can
   still see the browsers they turned on, under Privacy, and remove them. Signing out ends the
   subscription in that browser and on the server.
7. **The key of the server's identity belongs to no organisation.** It is sealed with the
   server's own secret, and opened before an alert is marked as told.
8. **Known push services only.** The address of a subscription comes from the browser. Without
   a list, an administrator of one organisation could make the server send requests to any
   machine it can reach. Redirects are refused for the same reason.

## Consequences

- An iPhone or iPad allows alerts only to a page on the Home Screen. The page says so.
- The console needs a certificate the browser trusts, and the server a way to the Internet.
- An alert the server was stopped in the middle of, as at an update, is told once more after
  its next start. Somebody may then hear it twice.
- An alert whose delivery failed three times is tried again after an hour, for as long as its reason is there. The page
  says that the last one did not arrive.
- An alert that reached nobody stays open (migration 121). The first browser that turns alerts on hears what is still
  wrong, and the overview says when nobody would hear anything.
- The room left on the disk of the server is measured once a minute, in the folder where the program keeps its data. With
  less than 3 GiB, and again with less than 1 GiB, whoever runs the platform is told, and nobody else. A database on
  another machine is not seen.
- A computer with a storage server counts as one that others go through. After an orderly stop it has two hours.
- The server cannot tell of its own end. That takes something outside of it. It tells afterwards: it writes down every minute
  that it runs (migration 127), and after a gap of more than 5 minutes whoever runs the platform gets one message with the two
  times. It comes 10 minutes after the start, when it is known whether the devices others go through are back, and counts
  those that are not instead of one more message for them. Two gaps with less than 10 minutes between them are one. The
  times are in the message, which the push service cannot read, and no reason is given: nothing here knows it.
- A server of one's own for messages, such as ntfy, would keep the browser makers out. It is
  left for later: on an iPhone it passes through Apple all the same.
- Tried with the example of RFC 8291, and with a message handed to the real service worker in
  Chromium. Not tried yet through a real push service, nor on an iPhone.
