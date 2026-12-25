# ADR 0070: Look in the public lists for certificates that NeroNet did not order

- Status: Accepted; built, not yet tried with Cert Spotter itself
- Date: 2026-12-24

## Context

Every certificate that browsers accept is written in public lists (certificate transparency). NeroNet knows each key it
ordered a certificate for ([ADR 0066](0066-certificate-of-the-door.md)), so any other certificate for `*.<ending>`, or for a
name directly below it, was got by somebody else: the owner with another program, or a person who can write in the domain and
wants to stand in front of a page. The CAA record is there to prevent the second, and does not where others may order too.

The lists cannot be asked for one domain. They have to be read whole, which is far too much for a home, or through a service
that has read them.

## Decision

1. **Off until an administrator wants it**, with their password, because an outside service learns something. The console says
   what: the ending of the names and the address of the server.
2. **Nobody is asked before our own certificate is there.** Since then the ending is in the lists anyway.
3. **Cert Spotter is asked, once a day.** It answers without an account for personal use, gives the key of each certificate,
   and goes on from the last answer. crt.sh has no such cursor and is often away. An answer is a claim of that service: it can
   raise an alert, and changes nothing else.
4. **A certificate is ours by its key**, which is noted before the order leaves. A renewal is therefore never a false alarm.
5. **Only what could stand for a page counts**: valid now, not revoked, for servers, and for all the names or one directly
   below the ending. The ending itself, and names of the rest of the domain, may have certificates of their own.
6. **What was found rings** for administrators with alerts on, once for each key, and stays on the page until one says with the
   password that they know it. That is written in the audit log.

## Consequences

- Whoever controls the server can turn this off, or hide what is found. It watches the domain, not the server.
- A certificate is seen up to a day and a half after it was made, and nothing is closed by it.
- A program of the owner that makes a new key at each renewal rings each time. The CAA record refuses it anyway.
- If the service is away, the page keeps the date of the last look that went well, and it is asked again after six hours. After three days without a look that
  worked, administrators with alerts on are told.
- Twenty findings are kept. The page says that there may be more, which are read once those are known.

## Tried

Against a stand-in with the documented answers: our own certificate, one of somebody else, those that do not count, many at once,
a service that is away, and another ending.
