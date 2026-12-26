# ADR 0085: Told from outside when the server does not answer

- Status: accepted. Written and tested, not yet tried with a real phone or a real power cut
- Date: 2026-12-26

## Context

A server without power, or whose line is down, cannot warn anybody. It says that it was off when it is back (ADR 0056), which is
too late, and says nothing of a line that was down while it ran on. Many people have a machine elsewhere already: a gateway on
a small rented server. That one can see that home is silent.

## Decision

1. **One device elsewhere is the watch.** An administrator of the platform picks it, with their password and a code, and turns it off with
   their password. Nothing
   is sent anywhere until then. Offered are devices that are on and can do it; a phone cannot. The page names the
   other devices with the same way out to the Internet: one in the same house goes off together with the server.
2. **It gets ready-made messages and no key.** The server makes the whole Web Push request beforehand, one for each browser of
   the platform's administrators: encrypted to the browser, and signed. The watch cannot read or change them. It learns how many
   browsers there are, who makes them, and their push addresses, which are of use only with a signature of the server. The page
   says that whoever runs the watch could learn this, and when home is silent.
3. **What a stolen watch can do**: send that message again, or others without any content, since the signature covers the push
   service and the time and not the message. So it is good for two hours only and renewed every 15 minutes, and a browser shows a
   message that it cannot read without a sound. It never carries words of the thief.
4. **Only an answer of the server is an answer.** A proxy or a tunnel in front of a home without power answers in its place,
   with 502, 530 or even a page and 200. The control plane marks each answer of its own, a refusal too, and everything without
   the mark is silence. So is an answer that something is broken inside.
5. **Calm.** After 5 minutes of silence it sends, once. That is longer than a router that restarts or an ordinary update. After
   that nothing for an hour. If the line of the watch itself is down it tries again each minute, and stops when home answers.
6. **It needs nothing from home to send.** It keeps the addresses of the push services from the time when all was well, because
   its resolver may be at home. It uses no proxy and no NeroNet exit. It survives a restart: the messages, the addresses and when
   it last told are in one file beside its identity, for its owner only.
7. **The server itself says that it is back**, at once and once: from when to when, whether it was off or could only not be reached
   from outside. It believes the watch that it told, and nothing else: since when, it knows from the last heartbeat of the watch.
   This message takes the place of the first on the phone, also where neither had arrived yet.
8. **Where it may send** is a list in the node itself: the push services of the browser makers, over https, to public addresses,
   without following a redirect. It makes the request from fixed fields. A server in the wrong hands cannot make
   its devices call other machines.
9. **A trial goes the same way** as the real message, to the browsers of who asks.
10. **The choice ends** when the device is blocked, held, removed, hidden, or goes to another person or organisation. The overview says so. It
    goes on when the device replaces its key, for which it proves that it has both. When the watch itself falls silent, that is
    an alert like that of a gateway.
11. **Stopped on purpose.** Before an update the installer lets the watch know, and it is quiet for 30 minutes at most. By hand:
    `node scripts/planned-stop.js` in the container of the backend.
12. **Older ones stay as they are.** A device without `server-watch-v1` is not offered, and one that is not the watch gets
    nothing.

**The way to alerts on one's own phone.** The overview said that alerts reach nobody, with a link to a long page. Now they are
turned on right there, and a code opens the page on the phone, with the steps for an iPhone. It also says when alerts reach a
computer only: that one is off too when the power is.

**Later:** the watch can write to Telegram too, with a bot of its own ([ADR 0087](0087-telegram-from-outside.md)). Point 2 holds for the
browsers; of that bot the watch does hold the token.

## One machine, ready for several

- The watch looks at the name under which it reaches the server, not at a machine. With a second server behind that name it
  stays quiet as long as one of them answers.
- What was chosen, "quiet until" and "already told" are in the database, one row for each watching device. Only the
  sealed messages are made anew by whichever server answers: any set is as good as another. What the watch itself told is in its own file and
  is reported until the server has heard it.
- Times are compared by one clock each: those of the server by its database, the 5 minutes by counting looks. The end of a
  signature is the one time that a push service judges.
- A new node leaves its report out when an older server refuses it. A server that goes back a version sends none, and the
  watch forgets what it had until the server is new again.
- A server that starts ends "quiet until". With two behind one name, the one that starts ends the quiet of the one that stops: to be
  settled when there are two.
- A server of a release before `told_heard` never says that a report was heard, so the watch repeats it with every heartbeat. Turn the
  watch off before a server goes back to such a release.

## Not done

- A service of somebody else as the watch: it would learn when a home is without power.
- Two watches. The second would send the same message again.
- What the push services answer the watch does not remove a browser. The server finds that out itself.

## Consequences

- The rented server has to run a node of this version before it can be chosen.
- Who takes over the server's proxy, and not the server, can keep the watch quiet by adding the mark to an answer. That
  proxy sees the same traffic today and could stop it.
