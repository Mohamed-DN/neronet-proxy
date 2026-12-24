# ADR 0066: NeroNet gets the certificate of the door, and never has its key

- Status: Accepted; built, not yet tried with deSEC itself or a public authority
- Date: 2026-12-24

## Context

The door ([ADR 0064](0064-https-door.md)) needs a certificate that every browser accepts, for `*.<ending>`, and a new one
every few weeks. The names exist only in the mesh, so an authority cannot visit them: the proof has to be in the public
DNS. The usual way gives the program a key of the DNS provider, which for most of them can change every name of the domain,
the mail and the web site included. People do not hand that to a program at home, and should not.

## Decision

1. **The key is made by the door and stays there.** The door says its public half and signs a request for one name. The
   server writes the request itself from these two, so nothing else can be asked for by a device, and checks that what
   comes back has that key and that name. Only what the device with the door asked with is ordered: a device that lost the
   door may have lost it for a reason. The door makes a new key for each certificate.
2. **The server orders.** It has the account at the authority (Let's Encrypt) and waits, tries again and says what is wrong.
   The door has no way out to the Internet of its own for this, and the node only carries a request and a chain.
3. **Two records, made once by the person.** A CNAME sends the authority from `_acme-challenge.<ending>` to a text record at
   deSEC, a DNS service of a non-profit. A CAA record lets only this account order, and only with this kind of proof
   (RFC 8657). NeroNet never has a key of the person's domain.
4. **The least right at deSEC.** The person gives a strong token once. With it the server makes a domain with a name by
   chance and a token that may write that one text record; it tries that this token can do nothing else, keeps it sealed
   with the organisation's data key, and ends the strong one. If that fails, the console says so.
5. **Nothing is ordered before the records are right.** The server asks the domain's own name servers. A certificate is
   ordered at most every 36 hours, except for another ending of the names, or once in that time for another device with the
   door. A refusal doubles the pause from five minutes to twelve hours, or makes it as long as the authority says, up to a
   week, and no button shortens it: an authority stops answering who asks too often. Renewal starts with a third of the time left.
6. **Off until an administrator wants it**, with their password, after reading the authority's terms. Before that nothing
   outside is asked. A failure of three days is an alert, and so is a door that does not ask for the next certificate or
   does not use the one there is, and a device that got the door and never asks, but not a door that was closed. A certificate of one's own in the door's directory goes
   first.
7. **Records that let others order too can be accepted.** Some DNS providers add CAA records by themselves; Cloudflare does
   while it makes certificates for the domain, and they cannot be removed one by one. The console shows them and
   says what this means, and an administrator may accept these; it is written in the audit log. One that comes later is shown and written
   down, and does not stop a renewal, which would protect nothing. Without our own record, as `issue`, nothing is ordered.

## Consequences

- Who controls the server can order a certificate for the names with a key of their own, since the account is there. The
  door's key is not theirs, and past certificates are not opened. The public lists of certificates show such an order.
- A stolen token of deSEC, or a deSEC name that somebody registers later, gives no certificate, because the CAA record names
  another account. Where the provider adds records that let everybody order from the same authority, this does not hold.
- The CAA record holds for everything below the ending: a program there that gets certificates with an account of its own is
  refused at its next renewal. The console says so beside the record.
- The token kept can write one record, but read all of the account at deSEC: it should be an account for this alone.
- A device that had the door before keeps the certificate it has until that ends.
- `*.<ending>` is public in the lists of certificates; the names of services are not.
- Two parties more: the authority, and deSEC. If deSEC is away, the certificate there is lasts at least weeks longer.
- After another ending is chosen the records have to be made again. The old ones are left in the domain of the person.

## Tried

`scripts/dev/test-door.py` has a door that makes its key, a server that orders from a test authority (Pebble) and a stand-in
for deSEC with its rules, and a browser that trusts that authority and opens the pages: missing and foreign records, a renewal
while the door runs, and that the key is only in the door's directory. The container of the door runs, and makes its key,
beside a real gateway in `scripts/dev/scenarios/door.py`, with a certificate made there. The stand-in follows deSEC's documentation, not a
trial with it.
