# ADR 0064: A door that opens the network's web pages over https

- Status: Accepted; built. The certificate is [ADR 0066](0066-certificate-of-the-door.md)
- Date: 2026-12-24

## Context

A service has a name ([ADR 0062](0062-names-for-services.md)), but a browser still warns when its page has no
certificate, and many programs at home have none or one they made themselves. The tunnel encrypts everything already; what
is missing is a certificate a browser accepts, and a place that uses it.

A general web server (nginx, Caddy, Traefik) does this and much more. It would not know who may use which service, it
brings an administration of its own, and it would have to be kept up to date beside the network.

## Decision

1. **A program of its own, `neronet-door`.** It reads what strangers send and holds the certificate's key, so it has nothing
   else: its own user, no key of the mesh, no state of the node, no port. A mistake in it does not give the network away.
2. **The node decides, the door serves.** The node ends the TCP connection, asks the policy that judges packets, and brings
   the bytes over a unix socket after one line that says which service and which device. The door takes connections only
   from the node's user, asked of the kernel. When access ends the node closes its side, and everything on it ends.
3. **One connection, one service.** The name in the handshake and the one in every request must be the service's. With a
   certificate for all the names browsers reuse a connection for another name; they get 421 and open a new one.
4. **The target comes from the service**, never from a request. Refused are the mesh, link-local and metadata addresses,
   NeroNet's own programs, and file servers that decide by the caller's address. http goes only to the same machine or
   a private network. https is accepted by the program's public key and nothing else.
5. **A program is told who calls by the door alone.** Headers with which proxies say this are removed when they come from
   outside, and so is every name with an underscore, which many programs read as a hyphen. The door writes three:
   `X-Forwarded-For`, `-Proto` and `-Host`, and a program should be set to trust those from the door and no other:
   proxies have too many names for the same thing for a list of them to be complete. It calls programs of its machine
   from 127.0.0.2.
6. **Neighbours are strangers.** All pages share a domain, so a browser counts them as one site and sends their cookies
   along. A change, or a WebSocket, asked for by a page of another name is refused, with an exception per service. `Domain`
   is taken out of every cookie.
7. **The log says who used which page**, with the status and the size. Never a path, a query or a cookie.

8. **One device has the door**, chosen by an administrator who confirms it with the password. A page is a service of that
   device, or of a thing in its home network, and only under a public ending: no authority vouches for a private one.
9. **The first key is seen, then accepted.** The door asks every program once a minute whether it is there and says which
   key it shows. An https page stays closed until an administrator accepts that key with the password, and closes again
   when the program shows another one.
10. **What changed is closed.** A page that gets another target, or goes, ends its open connections, downloads too.
11. **`Clear-Site-Data` does not pass.** A browser clears the cookies of the whole domain with it.
12. **The machine has the last word on where a page leads.** The node takes a program of its own that was named to
    it (`SOVEREIGN_LAN_OWN_PROGRAMS=127.0.0.1:2342`), or a thing of a home network it was told to offer, and leaves everything
    else out of the door's list. A program that listens only to its own machine often asks nobody for a password.
13. **As a container it has nothing but its files.** `docker-compose.gateway-door.yml`: a user of its own, no capability, a
    read-only system, no port on the host, and a network apart from the console's containers. No page leads to 127.0.0.1,
    where in there no program of the user's is.
14. **Where the owner signs the list of devices, the pages are on it** ([ADR 0047](0047-signed-device-list.md)): name,
    address in the mesh, program, keys, and the device that opens them. The node of the door opens a page only as it was
    signed, and a gateway that checks the list leads its name nowhere else. A new page waits for the next signature like a
    new device. This replaces a memory of the door, with which the server could still have named the first target.
15. **Without https a visitor is sent on, and gets nothing else.** At port 80 of a page's address, and only for a device
    that may open the page, the door answers one request with the same path at the page's own name over https, whatever
    name was asked for. Anything but `GET` and `HEAD` is refused, because what came with it was sent in the clear. The
    status is 307 and not to be kept, so a browser does not remember it after the page is one no more. There is no
    `Strict-Transport-Security` either: a program may set its own. A gateway from before this drops port 80 as it did.

## Consequences

- Without that signature, who controls the server controls where the names lead, within what the device offers.
- Who administers the machine with the door can read what passes and act as the person signed in. It belongs at home,
  not on a rented server, and the console has to say so where it is chosen.
- A script of one page can still set a cookie for the whole domain, which the others receive. Pages that are not trusted
  belong under a domain of their own.
- A program that takes everybody on its own machine for the owner takes the door's visitors for the owner too, if it does
  not tell 127.0.0.2 from 127.0.0.1.
- A service of a device without the door is no page, since the door does not go back into the mesh.
- HTTP/3 is not offered, and `Alt-Svc` is removed: it would lead past the door.
- A page sees the address of the device, not the person. Signing in stays with the page.

## Tried

Against real connections in the tests: both HTTP versions, a WebSocket, another name in the handshake and in a request on an
open connection, forged headers, requests from neighbours, a program with another key, one that is off, a connection
brought by another user, one device that opens as many as it can, and files replaced while the door runs. The node's side: a
phone behind a gateway that opens a page, and a connection that ends with the access. All together in
`scripts/dev/test-door.py`: a phone with a store app's profile, whose Chromium trusts one authority made for the test, opens
two pages of a home by name. Not yet tried with a certificate of a public authority or on a real phone.
