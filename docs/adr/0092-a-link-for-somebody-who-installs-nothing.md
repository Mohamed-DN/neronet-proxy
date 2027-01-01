# ADR 0092: A link for somebody who installs nothing

Status: accepted. 27 December 2026. Builds on [ADR 0053](0053-services.md), [ADR 0064](0064-https-door.md),
[ADR 0066](0066-certificate-of-the-door.md) and [ADR 0090](0090-a-pass-for-a-visitor.md).

## Context

A pass is for a visitor with a WireGuard app. The aunt who wants to see the photos of the party has a browser and no wish for an app. The
usual answers put the pages on the Internet: a port opened at home, or a server of somebody else that opens the encryption and reads what
passes. Until now NeroNet published nothing at all.

## Decision

1. **A link opens one page, in any browser, until a time.** An owner or an administrator makes it, for 15 minutes to 30 days, and can take it back
   at once. Only a page of the door can have one. At most 20 run at a time in one organization, 5 for one page.
2. **Encryption ends at home.** An entrance, a device with an address on the Internet, reads the name that a browser asks for, passes the bytes
   on through the mesh and holds no certificate. The door at home answers.
3. **Off until somebody chooses the entrance.** That takes the password, and so does every new link. Closing a link does not.
4. **The entrance reaches nothing and nothing reaches it**, whatever the default of the organization, a list or a rule says, for as long as it is
   chosen. The one exception is a page with a running link. A rule that blocks still blocks: what an administrator closed stays closed.
5. **Whoever comes from the entrance needs a link**, also for a service that is open to everybody.
6. **The secret is made in the browser of the administrator** and stands behind the `#` of the link, which browsers do not send. The server
   keeps the SHA-256 of it, tells that to the door and never shows it again. It is in no log.
7. **The entrance is another machine than the door and than this server.** Together with the door it would be a hole in the wall at home. Together with
   the server, whoever takes the entrance over has the server too, which can order a certificate.
8. **No link while others may get a certificate for the names.** Who stands at the entrance and has a certificate could read everything. So the
   CAA record that names our account has to be the only one, and foreign ones that were accepted (point 7 of ADR 0066) mean no links. The records
   are looked at again for each new link, and once a day while one runs: a foreign record closes the links, and they open again when it is gone. That is an
   answer of its own, from the CAA records alone (`only_ours_for`, migration 156): no other problem of the certificate changes it. Name servers that do
   not answer change nothing for three days. After that no link is given out until the records could be read. With a certificate that somebody got without NeroNet there are no links, because nothing is known then about
   who else can get one.
9. **None where the devices are on a signed list** ([ADR 0047](0047-signed-device-list.md)): the server could add a link that the owner never signed.
10. **Not every page.** Refused are file spaces, the console, the shared sign-in, and what is known by its name or its port to manage machines, the home,
    the network or accounts. That catches a mistake and nobody who hides one. The console is also known by a header on its answers
    (`X-Nero-Console`), so the door closes it to visitors at whatever address the page leads. What a page manages is not known here, and every answer says so
    (`managing: "unknown"`): whoever shares it has to look.
11. **A link ends with what it was made for**: with its time, with its maker's right to run the organization, when the page is switched off, leads to
    another program or is deleted, and when another entrance is chosen or none.
12. **The hours of a service's list ([ADR 0091](0091-hours-of-an-access.md)) do not hold for links.** A link is no entry of the list. It has its own end.

## How

`organizations.entrance_node_id` and the table `service_links` (migration 152). `Links.given` says which links count now, by stored values alone.
The access rules and the network map both read it, so a link and the way for it come and go in one document. For its page the entrance
stands in the rules as a device on the list would, and two rules drop everything else from it and to it, as for a pass. The nodes, the
simulator, the preview and the policy tests read the same list, and a test compares the four for every pair of devices. The policy tests judge a
new link like any other access.

The entrance gets the names and addresses of the pages (`entrance_pages`), and only when it says `web-entrance-v1`. The door gets the addresses of
the entrance (`door_entrances`), also without a link, and the links with their hashes and ends (`door_links`), when it says `door-links-v1`.
Without both nothing is given out.

Triggers set the end of a link to now, in the same transaction as the change that ends it, and move the versions. Every five seconds each server
removes what is over and writes it into the audit trail, also while a new server is on trial. The door holds to the end by its own clock when
this server does not answer. After a restore from a backup all links are gone: one taken back since then would work again.

The door reports when a link was last used, by the minute. The first time is an alert for the administrators.

An entrance that is moved to another organization is blocked and ends its links, as one that is no longer chosen (migration 154).

**Whether two devices are one machine** is told from the public addresses they are seen at, for IPv6 from the network. The
server's own addresses are those behind the names in its settings. Where one of the two sides is unknown the page says
`null` and refuses nothing. For a server behind a proxy of somebody else `false` proves nothing, since its name leads to the proxy. Two machines behind
one address count as one.

A gateway of store apps cannot be the entrance, because it sends the packets of other devices too, which no rule about its own address
stops. An exit can: its other work goes on.

## Consequences

- **Whoever has the link is in.** It can be passed on, and it opens everything that the program shows without a sign-in of its own. A page that takes
  whoever comes from the network at home for the family is not for a link.
- **The entrance sees** which name is asked for, from which address, when, and how much passes. It never sees the content, nor the link. Whoever runs that
  machine knows the same.
- **The name becomes public.** One A record for each shared page is made by hand, and anybody can read it. There is no wildcard. It stays after the link has
  ended, until somebody removes it, and leads to an entrance that answers nothing.
- **A server that was taken over can make links**, as it can give access to any service, and an administrator who was taken over can too, with the password.
  The audit trail and the alert show it. The signed list is what holds against that, and with it there are no links.
- **What the CAA record gives.** With `accounturi` and `validationmethods=dns-01` it lets one account order, and only with a proof in the DNS. So the machine
  at the entrance gets no certificate, although the name leads to it. It holds for authorities that follow RFC 8657, not against one that
  breaks the rules, not against whoever controls the domain, and not against this server, whose account it names. The public lists
  ([ADR 0070](0070-look-in-the-certificate-lists.md)) show a certificate afterwards.
- As long as it is chosen, a device that is the entrance cannot be managed over the mesh. Somebody who opens a shell on it that way needs another one.
- **Taken away again, the device is blocked** until an administrator unblocks it. It stood open to the Internet, and as an ordinary device it
  would reach whatever the rules let every device reach. Whatever else it did stops too: a device that is also an exit, or tells when the server is
  off, has to be unblocked or replaced.

## Not done

- One entrance can hold 1,024 connections at the door, and 512 of them before they show a link. More strangers than that push out those who came
  first, and never a device of the network or somebody whose link is open. Whoever sends hundreds of connections in a second can still keep new visitors
  out while it lasts.
- A page cannot leave a service worker with a visitor: the script would read the secret of the next link. A program that needs one works without
  what it does offline.
- An entrance that is moved to another organization is an ordinary device there.
- The door lets a link into three browsers. It counts by itself, and the pages do not show how many there were.
- A record that lets others order, made after the last link, is seen when the next certificate is ordered or the next link is made, not at once.
- An entrance that moves to the machine of this server later is seen when somebody opens the page of the links or makes another one.

## Going back

An older server does not know the entrance: it sends no links, so none opens, and the entrance is an ordinary device for it. So choose no entrance before going
back: it is blocked then, for the older server too.

## More than one server

All of it is in the database. New links wait for the row of the organization, so two servers never count at once, and of two that remove a link one
writes it down.
