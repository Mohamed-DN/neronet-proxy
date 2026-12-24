# ADR 0064: A door that opens the network's web pages over https

- Status: Accepted; the program and the node's side are built, the console does not use them yet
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
   `X-Forwarded-For`, `-Proto` and `-Host`. It calls programs of its machine from 127.0.0.2.
6. **Neighbours are strangers.** All pages share a domain, so a browser counts them as one site and sends their cookies
   along. A change, or a WebSocket, asked for by a page of another name is refused, with an exception per service. `Domain`
   is taken out of every cookie.
7. **The log says who used which page**, with the status and the size. Never a path, a query or a cookie.

## Consequences

- Who administers the machine with the door can read what passes and act as the person signed in. It belongs at home,
  not on a rented server, and the console has to say so where it is chosen.
- A script of one page can still set a cookie for the whole domain, which the others receive. Pages that are not trusted
  belong under a domain of their own.
- A program that takes everybody on its own machine for the owner takes the door's visitors for the owner too, if it does
  not tell 127.0.0.2 from 127.0.0.1.
- HTTP/3 is not offered, and `Alt-Svc` is removed: it would lead past the door.
- A page sees the address of the device, not the person. Signing in stays with the page.

## Tried

Against real connections in the tests: both HTTP versions, a WebSocket, another name in the handshake and in a request on an
open connection, forged headers, requests from neighbours, a program with another key, one that is off, a connection
brought by another user, one device that opens as many as it can, and files replaced while the door runs. The node's side: a
phone behind a gateway that opens a page, and a connection that ends with the access. Not yet tried with a browser or a
certificate of a public authority.
