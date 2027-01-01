# NeroNet engineering roadmap

## Order of work

Decided on 2026-12-22, after comparing the code with Tailscale, NetBird, Headscale,
Netmaker, Pangolin and Twingate, and reading what their users complain about. NeroNet is
for people who value their privacy ([ADR 0049](adr/0049-for-people-who-value-their-privacy.md)),
so what they use every day and what is recorded about them come before more protocols. This
order replaces the one in section 10. Nothing listed further down is dropped.

One rule holds for all of it: joining and using the network takes no terminal, on any
system. Commands stay for the people who want them, one click away.

A feature is not delivered because it is listed here. Effort: S is days, M is one to three
weeks, L is more.

### Now

| Feature | What a person gets | Effort | Risk | Needs |
|---|---|---|---|---|
| Services ([ADR 0053](adr/0053-services.md)) | Photos, files or a desktop by name, with who may use it and until when; whoever is left out asks with one button | M | Access rules | - |
| Reliable reconnection | Moving from Wi-Fi to mobile, the network comes back by itself | M | Data plane | - |
| Privacy page and retention ([ADR 0052](adr/0052-the-history-has-an-end.md)) | What the server keeps about people and devices, for how long, and a choice of when the log ends | M | The chained trail has to stay verifiable | - |
| Decoys inside the network ([ADR 0055](adr/0055-decoys.md)) | A door nobody should touch; whoever tries raises an alert. It warns, and never attacks back | M | False alarms | Services |
| A server without a terminal ([ADR 0054](adr/0054-a-server-without-a-terminal.md)) | One short installation, then a guide in the browser; backup and update are buttons | M | Data during an update | Signed releases |
| Alerts outside the console ([ADR 0056](adr/0056-alerts-outside-the-console.md)) | A phone or computer rings when a gateway is down, a decoy was touched or somebody waits, with the console closed | S | What the message reveals to the channel | - |
| Working while the server is off ([ADR 0020](adr/0020-data-plane.md)) | A restarted node reconnects with the last map it held, and hears from the server again by itself. The apps come later | M | A withdrawn access must not come back | - |
| Things of the home network ([ADR 0058](adr/0058-things-of-the-home-network.md)) | The printer and the cameras at home from anywhere, one at a time, for the people chosen | M | What a camera itself lets a visitor do | Services |
| One name at home and away ([ADR 0067](adr/0067-home-address-from-outside.md)) | A name of one's own opens a file server, photos or a page at home and away, with nothing to change on the devices | S | Windows and some browsers may not ask NeroNet for the name | Things of the home network |
| A whole home network ([ADR 0061](adr/0061-whole-home-networks.md)) | Everything in a home, or in five homes with the same addresses at once, also from a phone with the WireGuard app | L | It opens what has no password too: off until the machine at home agrees | Services |
| Names for services ([ADR 0062](adr/0062-names-for-services.md)) | `nerofs.casa.neronet` in place of an address, made with the service and gone with it, also on a phone with the WireGuard app | M | A name that leads to the wrong machine | Services |
| An address for every service ([ADR 0065](adr/0065-address-for-services.md)) | Two shared folders at one home, both opened by name and without a port; the program still sees which device calls | M | A second policy that drifts from the first: there is none | Names for services |
| Alerts of the storage server ([ADR 0059](adr/0059-alerts-of-the-storage-server.md)) | A failing disk or a late backup of NeroFS rings on the same phone, with words on what to do | S | False alarms | The NeroFS side |

### Next

| Feature | What a person gets | Effort | Risk | Needs |
|---|---|---|---|---|
| iPhone and other devices with existing apps | WireGuard and similar store apps by QR code, with renewal, limits and removal on the site, and what such a device does not get said plainly | S | Third-party apps | - |
| HTTPS for services ([ADR 0064](adr/0064-https-door.md)) | The pages of a home with the padlock and no browser warning. The door is there, and NeroNet gets and renews the certificate ([ADR 0066](adr/0066-certificate-of-the-door.md)), and can watch the public lists for others ([ADR 0070](adr/0070-look-in-the-certificate-lists.md)); not yet tried with a public authority or on a real phone | L | The ending of the names is public in the transparency logs, the names are not | Services |
| A link for somebody who installs nothing ([ADR 0092](adr/0092-a-link-for-somebody-who-installs-nothing.md)) | A relative opens one page in a browser until a time, through a rented server that cannot read it. Off until an entrance is chosen. It is there, not yet tried on a real phone | L | Opens a door to the Internet: whoever has the link is in | HTTPS names |
| Groups of people and devices ([ADR 0082](adr/0082-groups.md), first part of [ADR 0031](adr/0031-device-groups-and-linked-networks.md)) | One change for "Family" in every service and rule, with what it opens or closes shown before. It is there, not yet used on a real network | M | Access rules | Services |
| Devices of one person ([ADR 0088](adr/0088-devices-of-one-person.md)) | Everybody opens their own computer from their own phone, and nobody else's, without a rule for each. Off until switched on. It is there, not yet used on a real network | S | A device wrongly taken for somebody's: each is confirmed | Access rules |
| A pass for a visitor ([ADR 0090](adr/0090-a-pass-for-a-visitor.md)) | A visitor scans a code with the WireGuard app and reaches a few chosen services until a time, without an account. It is there, not yet tried on a real phone | M | Whoever has the code has the pass | Services |
| Hours of an access ([ADR 0091](adr/0091-hours-of-an-access.md)) | A service open only on chosen days and hours. It is there, not yet used on a real network | M | Access rules | Services |
| Groups filled from NeroID ([ADR 0089](adr/0089-groups-from-neroid.md)) | Somebody from outside gets one key in NeroID and reaches one service here, and nothing more once it is taken back. Off until a group is tied. It is there, not yet used with a real NeroID | M | NeroID opens something here: only what an administrator tied, and a day without it closes it | Groups, shared sign-in |
| Blocking trackers and dangerous sites ([ADR 0072](adr/0072-names-that-are-not-answered.md)) | For phones and computers with the WireGuard app and for whoever uses an exit, without recording what was asked; or the filter the home has already, such as AdGuard Home. It is there, not yet tried on a real phone | M | A wrong block breaks a site: there are exceptions | Name resolution |
| Names of a home ([ADR 0105](adr/0105-names-that-a-home-answers.md)) | A gateway asks the resolver of its home for the names under a few domains, and for no other name; a device hears only of what it may open. It is there, off, not yet tried with AdGuard Home, Pi-hole or a real phone | S | Names of the home would leak if another resolver were asked: none is | Name resolution |
| Ping in a home ([ADR 0109](adr/0109-ping-in-a-home.md)) | From outside a ping says whether a thing at home is there, as it does at home. It is there, not yet tried on a real phone | S | It would tell what is there: only who may open the thing gets an answer | Things of the home network |
| Printers that phones find ([ADR 0110](adr/0110-printers-that-phones-find.md)) | A printer at home appears in the phone's own list also from outside, for whoever may use it. It is there, not yet tried with a real iPhone and a real printer | S | A phone may not ask this way through the WireGuard app | Things of the home network |
| Wake-on-LAN ([ADR 0073](adr/0073-waking-a-computer-at-home.md)) | A home computer that sleeps wakes when somebody who may use it opens it. It is there, not yet tried with a real computer | S | What opens a service by itself wakes it too | A device that is on at home |
| Told from outside when the server does not answer ([ADR 0085](adr/0085-told-from-outside.md)) | After a power cut at home a device elsewhere rings on the phone within minutes, and the server says when it is back. It is there, not yet tried with a real power cut | S | False alarms | A device elsewhere |
| Keys for other programs ([ADR 0084](adr/0084-keys-for-other-programs.md)) | Home automation or a dashboard reads which devices are connected, which services answer and the open alerts, and wakes one computer. It is there, not yet used by a real program | M | A leaked key: it opens no door and ends by itself | - |
| Alerts on Telegram ([ADR 0086](adr/0086-alerts-on-telegram.md)) | The same alerts in a chat with one's own bot. Off until somebody makes the bot. The device outside can write there too, with a bot of its own ([ADR 0087](adr/0087-telegram-from-outside.md)), made from the first one without copying a token ([ADR 0100](adr/0100-the-bots-in-one-place.md)). Other programs and bots write through the first one ([ADR 0102](adr/0102-bots-for-other-programs.md)), and it answers a few commands and wakes a computer ([ADR 0103](adr/0103-commands-and-other-bots-through-the-first-one.md)). Not yet tried with the real Telegram | S | Telegram reads the text, which holds no names | - |
| Sign in with a passkey ([ADR 0099](adr/0099-sign-in-with-a-passkey.md)) | A finger, a face or the PIN of the device instead of name, password and code. It is there, not yet tried on a real phone | S | Somebody made to put a finger on it: only the ordinary session opens | A name and https |

### Later

New work on NeroNet's own apps and installers comes after everything above (owner,
2026-12-22). iPhone, iPad and TV apps also need Apple's paid programme: nothing starts before
the owner says so. Then: desktop and terminal in the browser, several networks on one device, MASQUE
over HTTP/3 only where measurements show networks the present methods do not pass
([ADR 0063](adr/0063-which-vpn-protocols.md)), a NeroFS folder as a ready-made service.

For later, designed and not started: every device under its person, also without an account, and several NeroNets
seen and managed from one place ([design](design/devices-and-several-networks.md)).

### Promised once, and not finished

Found on 2027-01-01 by comparing the older plans with the code. None of it had been decided away.

| What | What is there | What is missing |
|---|---|---|
| Deleting one's own account on a chosen date | The server does it (`modules/nuke/routes.js`) | A page for it |
| Warrant canary | The address answers and checks a signature | A way to publish one: today it can only say that none was published |
| A home router as a node and an exit ([ADR 0039](adr/0039-router-exit-nodes.md)) | The decision | The package |
| Exits through Tor ([ADR 0038](adr/0038-tor-exits-and-onion.md)) | The decision | Everything |
| Three-hop paths | Cells and choice of path | Circuits, after an outside review |
| Two networks joined | Agreements and their page | The devices of the other network; belongs with several NeroNets |
| Permissions and roles of one's own ([ADR 0030](adr/0030-iam-permissions-roles-grants.md)) | Fixed roles, groups | A decision: still proposed, and groups may be enough |

### Not planned

- Rosenpass: NetBird deprecated it, and the hybrid handshake covers the same need.
- Cryptography of our own.
- Root shell access built into the node: one mistake would give away every machine.
- More disguises without a measured gain. Timing alone gives away many TLS-style proxies
  ([NDSS 2025](https://censoredplanet.org/papers/rtt-fingerprinting.pdf)).
- Usage statistics sent to anybody.

## Current delivery order and retained plans

The current product sequence is recorded in the [README](../README.md#roadmap):
security/recovery, reliable UDP/DERP, an installable single-node product and native
clients, optional transports/Tor, then HA. The [deployment profiles](en/deployment-profiles.md)
distinguish simple installation, database-only redundancy and full service HA.

The detailed tracks below are retained from the earlier engineering plan. Their
measurements, dates and claims need revalidation against the current implementation;
in particular, stateless API operation and complete HA are not established results.
Moving a feature later does not remove it. The [ADRs](adr/) and [archive](archive/)
preserve its design context. TLS and isolated backup/restore now have implemented
flows in [TLS certificates](en/tls-certificates.md) and [backup/restore](en/backup-restore.md).

The [networking blueprint](NERONET_MASTER_NETWORKING_BLUEPRINT.md) extends this
sequence with a pinned upstream-source comparison and packages NR0-NR8. It retains
one WireGuard device and the accepted UDP/DERP-first architecture. Profiling,
rootless resource connectors, DNS, ingress, NAT improvements, optional transports,
multipath and PQC each keep a separate implementation and traffic gate. Research
does not mark any of those gates complete or replace the retained plans below.

The owner selected a Graphify-inspired community graph as the primary console
direction, within the DarkNero product family. [ADR 0027](adr/0027-graph-console-and-evidence.md)
records the interaction model, provenance and authorization boundaries. This
supersedes the earlier fixed radial/straight-edge preference while retaining its
history. Authenticated peer-path telemetry and real overlay validation remain
prerequisites for an observed-path view. The intended `neronet.darknero.com`
service name does not imply that DNS, TLS or a deployment is available.

## Earlier engineering plan

Kept as history. It is not an order of work any more: the order is at the top of this page.

Working document. Figures are measured against a running deployment; the methods are
reproducible from the commands in each section.

Last updated 2026-09-20. Decisions taken since are recorded in [`docs/adr/`](adr/).

---

## 1. High availability

This section comes first because the constraint shapes everything else.

### 1.1 Architecture decision: no multi-master PostgreSQL

Recorded as [ADR 0001](adr/0001-no-multi-master-postgresql.md).

Multi-master replication (BDR, Bucardo, bidirectional streaming) does not remove
split-brain. It converts it into write conflict resolution, and for network state
those conflicts have no correct answer:

- Two control planes assign the same overlay address to different nodes.
- A node is quarantined on one side and cleared on the other.

The decision is: **stateless control-plane instances over a single
consensus-backed source of truth.**

```
        ┌──────────┐  ┌──────────┐  ┌──────────┐
        │ control  │  │ control  │  │ control  │   no local state
        │ plane 1  │  │ plane 2  │  │ plane 3  │   all active
        └────┬─────┘  └────┬─────┘  └────┬─────┘
             └─────────────┼─────────────┘
                           │
                  ┌────────┴────────┐
                  │  PostgreSQL     │  exactly one primary,
                  │  primary        │  decided by quorum
                  └────────┬────────┘
                           │ synchronous replication
                  ┌────────┴────────┐
                  │  standby ×2     │
                  └─────────────────┘
                           │
              ┌────────────┴────────────┐
              │  etcd ×3 (or ×5)        │  quorum and leader key
              └─────────────────────────┘
```

Every control-plane instance is equal and active. None holds state in memory, so any
instance can serve any request. That is the property worth having — not database
multi-master.

### 1.2 Rules

1. **Odd number of voters.** Three tolerates one loss, five tolerates two. Four gains
   nothing over three and adds failure surface.

2. **Quorum lives outside the database.** etcd is a Raft cluster. The leader key has a
   TTL, and a primary that cannot renew it demotes itself without needing to reach
   anyone else.

3. **Fencing, not just demotion.** Patroni demotes a primary that loses the leader
   key, but a stalled process may never execute the demotion. A watchdog
   (`/dev/watchdog`) must reset the machine if Patroni stops responding.

4. **Never two sites alone.** Two data centres cannot form a quorum that survives
   losing one: the survivor holds 50%, not a majority. A third voter elsewhere is
   required. It can be a minimal VPS that does nothing but vote.

### 1.3 State that must leave process memory

| State | Current location | Target | Status |
|---|---|---|---|
| VIP allocator (Node) | database sequence | database sequence | done — `71cb108` |
| VIP allocator (Go) | in-memory map | removed with the Go server ([ADR 0007](adr/0007-remove-go-control-plane-server.md)) | open |
| Node registry (Go) | in-memory map + mutex | removed with the Go server | open |
| Token blacklist | Valkey | Valkey | done |
| Rate limit counters | Valkey | Valkey | done — `71cb108` |
| Heartbeat state | Valkey, flushed in batches | Valkey | done |
| Topology broadcast | Valkey pub/sub | Valkey pub/sub | done |

### 1.4 Verification

Each scenario must be executed and recorded. An untested runbook is documentation,
not resilience.

- Kill the primary: automatic promotion, no acknowledged write lost.
- Partition the network (`iptables DROP`): the isolated primary must stop accepting
  writes before another is promoted.
- Freeze the primary (`SIGSTOP`): the watchdog must fire.
- Lose one voter of three: the cluster continues. Lose two: it stops, which is
  correct.

---

## 2. Two control plane implementations

`pkg/control` contains a Go control plane — 1,021 lines across `server.go`,
`registry.go` and `vip.go`, plus `cmd/sovereign-control-plane`. No compose file
starts it.

What serves `/v4/control/register` and `/v4/control/heartbeat` is
`console/backend/routes/goBridge.js`, reached through nginx. Go nodes point at
`http://frontend:8443`; nginx proxies `/v4/` to `backend:8081`.

The Go server half has no persistence, no authentication and no tenancy. The client
and the protocol structs in the same package **are** used, by `cmd/sovereign-node`
and `cmd/sovereign-cli`, and the struct tags define the wire contract.

Decision: remove the server half and keep the package as protocol definition and
client; the contract becomes a JSON Schema generated from the Go structs
([ADR 0007](adr/0007-remove-go-control-plane-server.md)). The removal is not done. Until
it is, changes to the server half are changes to unused code. See
`pkg/control/README.md`.

---

## 3. Measured load ceilings

### 3.1 VIP allocation — resolved

Allocation read the whole nodes table and scanned offsets in JavaScript.

| Fleet | Before | After |
|---|---|---|
| 1,000 | 0.8 ms | 0.054 ms |
| 10,000 | 6.7 ms | 0.023 ms |
| 100,000 | 71 ms | 0.024 ms |

The old path was linear in fleet size and blocking on a single-threaded runtime: 71 ms
per registration meant roughly 14 registrations per second, with the whole API stalled
during each. It was also racy — two concurrent callers read the same used set and
picked the same address, against two UNIQUE columns.

Now a database counter plus one indexed probe. Constant time.

### 3.2 List endpoints — resolved

A node row serialises to 805 bytes. Unbounded `SELECT *` meant 77 MB per dashboard
request at 100,000 nodes. Pages are now capped at 500 with `total` and `has_more`.

### 3.3 Heartbeat write volume — resolved

Every node writes every 15 seconds. At 100,000 nodes that is 6,667 UPDATEs per second
through a pool of 20 connections, against a table with 11 indexes, each creating a row
version for autovacuum to reclaim.

Heartbeats now land in Valkey and flush in batches every 30 seconds — roughly 100
database writes per second for the same fleet. List endpoints merge the buffered
values over stored rows, so reads stay current.

Trade-off: up to one flush interval of telemetry is lost if Valkey goes down. Counters
and a last-seen timestamp can absorb that. Registration and quarantine remain direct
writes.

### 3.4 Fill factor — resolved

No column the heartbeat updates is indexed, so PostgreSQL can use HOT updates and skip
index maintenance, but only with free space in the page, and the default fillfactor is
100. Migration `010` sets the `nodes` fillfactor to 70.

---

## 4. Federation

`peering_agreements` and `PeeringEngine` implement cross-mesh peering.

### 4.1 Trust model

Signature verification alone is not the boundary. The token carries the initiator's
own public key, so a valid signature proves only that the sender holds a key they
chose. Acceptance therefore requires the operator to supply the key fingerprint,
obtained through a separate channel. A first attempt returns 428 with the fingerprint
to confirm.

The mesh identity is persisted at `$SOVEREIGN_DATA_DIR/peering_identity.pem`, mode
0600, on a named volume.

### 4.2 Sharing scopes

| Scope | Schema | Enforcement |
|---|---|---|
| Whole network (`scope_mode: ALL`) | present | not implemented |
| Specific subnets | present | not implemented |
| Individual devices (`shared_device_ids`) | present | not implemented |
| Shared exit nodes | missing | missing |

`acceptPeeringAgreement` fabricates two peered nodes with fixed addresses instead of
importing the peer's real ones. A node exchange protocol between control planes is
required.

### 4.3 Exit nodes offered to third parties

Operator diversity is the one property a single owner cannot provide for themselves.
A fleet of a thousand machines across many networks has full network diversity and
none of operator diversity: strong against an ISP or a destination, weak against
anyone able to compel that operator. Third-party exit nodes are the only source of
the missing property, which makes them a security feature rather than a capacity one.

Three things need designing before offering them:

- **Abuse handling.** Whoever runs an exit node receives the complaints for traffic
  leaving through it. This is the daily reality of Tor exit operators and the reason
  most people will not run one. An operator must be able to choose what exits through
  their node — port and destination policy — and that choice must be enforced at the
  exit rather than requested politely.
- **Per-exit rate limits**, so one node cannot be used to saturate another's link.
- **Accountability without deanonymisation.** An exit operator needs enough to answer
  a complaint without being able to identify the originating user, which is the same
  constraint Tor operates under.

### 4.4 Revocation — required, not implemented

The network owner must be able to withdraw a device they shared. Three cases, none of
which currently drop anything:

1. **Owner revokes one shared device.** The peer's sessions to that device must close,
   and its route must be withdrawn from the peer's mesh. Removing the row is not
   enough — an established tunnel survives it.
2. **Peer deletes their own devices, or triggers NeroNuke.** Their side of the
   agreement disappears. The local side must detect this and tear down, rather than
   holding routes to devices that no longer exist.
3. **Agreement expires or is revoked entirely.** All imported nodes, routes and
   sessions go.

This needs, in order:

- Revocation propagated to data-plane nodes, not only recorded in the database. The
  control plane returns `revoked_keys` in `HeartbeatResponse` for a retention window
  (24 hours by default), and a node that receives a new key re-syncs its policy. Revoking
  an agreement and destroying a user put keys in the window. Withdrawing one shared
  device does not yet. Without a data plane in use there is no tunnel to close.
- A peer liveness check, so a peer that stops responding is treated as gone after a
  defined interval rather than indefinitely.
- Cascade from NeroNuke into peering agreements: a wipe on either side must revoke
  outward.

---

## 5. Application layer

| Feature | Claimed | Actual |
|---|---|---|
| NeroDrop | P2P encrypted transfer, 64 KB chunks, BLAKE3 | `routes/nerodrop.js:68` emits a fabricated SDP string. No `RTCPeerConnection` in the frontend. |
| Cloud PC | Selkies WebRTC streaming, multi-monitor, USB/IP | Rows pointing at `wss://signal.internal.darknero.com`, a host that does not exist. |
| App Bundles | Provisioning for Nextcloud, Immich, Seafile, Guacamole | CRUD on `app_bundles`. No container orchestration. |

Interface without implementation. The console presents all three as active.

A fourth belongs on that list, and it is the one the product is named for. Onion
routing is implemented in `pkg/routing` — per-hop ephemeral keys, XChaCha20 with a
random nonce per layer, fixed 1420-byte cells, bounds-checked peeling — and covered
by tests including a regression suite. Nothing runs it. The package is imported by
`pkg/control`, the Go control plane no compose file deploys, and by its own tests;
`cmd/sovereign-node` does not import it. The console's per-device toggle writes
`onion_routing_enabled` and `onion_hops` to the control plane, and `HeartbeatResponse`
carries no onion field, so no node is told and no node would act on it.

Closing this is three pieces: carry the setting on the heartbeat the way revoked keys
are carried, have the node build a circuit through `/v4/control/circuit`, which is
implemented and answering, and put the data path through it. The first two are small.
The third is the product.

**Decision: NeroDrop is deferred.** File transfer over a mesh is a solved problem
(Syncthing, Magic Wormhole, or scp over the overlay). It does not differentiate.
Effort belongs in NeroNuke, the warrant canary and onion routing, where nothing
comparable exists.

NeroDrop is deleted (D8, [ADR 0003](adr/0003-remove-nerodrop.md)). Its routes were never ported off SQLite, so on a PostgreSQL
deployment, the production configuration, the page answered 500 and the client
substituted fixture transfers, presenting a history of transfers that had never
occurred. The component, the routes, the client methods and the fixtures are removed;
the `nerodrop_sessions` table is dropped in WP-104.

App Bundles is deleted (D8, [ADR 0014](adr/0014-confirm-earlier-decisions.md)). `routes/apps.js` was SQLite-only and `api.apps` in the
frontend had no callers. It claimed more than it did: `POST /apps/:id/start` set
`status = 'running'` in a table and started no container, then answered success. The
routes, the client methods, the fixtures and the seeded rows are removed; the
`app_bundles` and `app_share_links` tables are dropped in WP-104. The menu entry
labelled "Sovereign Cloud PC" rendered `components/AppBundles.jsx`, which despite its
filename calls `/cloud-pc`; that component is Cloud PC and is handled separately.

Cloud PC is frozen (D4, [ADR 0010](adr/0010-freeze-cloud-pc.md)). Its instances still point at `wss://signal.internal.
darknero.com`, which does not resolve, so streaming cannot connect: the listing and
the custom-domain management are real, the session is not. The code stays behind the
server-side flag `SOVEREIGN_FEATURE_CLOUD_PC`, off by default. With the flag off every
`/api/cloud-pc` path answers 404, including the public custom-domain gateway, and the
console hides the menu entry because `/api/features` reports it off. The component is
`components/CloudPc.jsx`.

---

## 6. Messaging

**Decision: no message broker for now** ([ADR 0002](adr/0002-no-message-broker.md)).

Valkey pub/sub covers topology events. A broker would add durable queues and retries,
which nothing currently needs. The cost is a second consensus system to keep from
partitioning, which conflicts directly with the high-availability design in section 1.

When durable messaging is required — container orchestration is the likely trigger —
the choice is NATS JetStream: a single Go binary with Raft-based clustering that
composes with the etcd quorum, rather than RabbitMQ's Erlang runtime and its own
partition handling.

---

## 7. Competitor feature parity

All referenced projects are open source. Study their solutions, reimplement within
this model, respect their licences.

| Feature | Reference | Effort | Benefit | Decision |
|---|---|---|---|---|
| SSO / OIDC | NetBird, Headscale | medium | Unblocks organisational adoption | Take |
| Hybrid handshake for the tunnel | Tailscale | medium | Post-quantum without writing crypto | Taken instead of Rosenpass ([ADR 0050](adr/0050-hybrid-post-quantum-handshake.md)) |
| DERP-style relay fallback | Tailscale | medium | Connectivity where P2P fails | Take — partial in `pkg/derp` |
| Internal DNS | Tailscale | medium | Names over addresses | Take |
| Declarative ACL language | Tailscale (HuJSON) | medium | Reviewable, version-controlled policy | Take, adapt |
| Certificate identity | Nebula | low | Simpler model to audit | Study |
| Kernel WireGuard | Netmaker | high | Near-native throughput | See 7.1 |
| Mobile client | NetBird, Tailscale | very high | Covers half of real devices | Take — one platform |
| Posture checks | NetBird, Tailscale | low | Already in `pkg/posture` | Complete |

### 7.1 Transport: WireGuard or the in-house Noise stack

A nonce reuse defect was found in the onion layer on 2026-09-12 that removed both
confidentiality and integrity. The Noise implementation in `pkg/crypto` is correct.
Same codebase, same week, opposite outcomes.

**Decision: WireGuard as transport**, with a hybrid post-quantum handshake between nodes
([ADR 0050](adr/0050-hybrid-post-quantum-handshake.md)) in place of the Rosenpass first planned
([ADR 0008](adr/0008-wireguard-data-plane-transport.md); design and measurements in
[ADR 0020](adr/0020-data-plane.md)). Gains:
existing formal audits, kernel performance, and the ability to state that the
transport is WireGuard rather than asking for trust in an unaudited implementation.

Onion routing is not expressible in plain WireGuard and remains a layer above. That is
where the differentiation is, and where external audit effort belongs.

---

## 8. Post-quantum status

| Layer | Status | Next |
|---|---|---|
| Node to control plane TLS | Go's defaults negotiate hybrid X25519MLKEM768 (`949e441`) and a test guards it. The compose stack's nginx prefers the same group and `smoke.sh` checks it. Nodes require HTTPS for a control plane on another machine | Refuse TLS 1.2, which cannot do it |
| nginx edge | `ssl_ecdh_curve` set in the console image (nginx 1.30, OpenSSL 3.5) and in `configs/nginx/nginx.conf` | An own nginx or reverse proxy needs OpenSSL 3.5+ too |
| Data at rest | ChaCha20-Poly1305 / AES-256 | None. Grover halves 256 to 128 effective bits |
| Tunnel KEX between nodes | X25519 + ML-KEM-768 when both nodes can; `SOVEREIGN_POST_QUANTUM=required` refuses the rest, stock WireGuard devices included unless the operator or the signed device list allows them | Update every node, then `required` |
| Tunnel KEX, stock WireGuard clients | X25519 with a random static 256-bit pre-shared key | The owner's signed device list on every gateway |
| VLESS + REALITY | Follows the fallback site: X25519MLKEM768 if it supports it, else X25519. Authentication is X25519 | Choose a site that supports it ([ADR 0063](adr/0063-which-vpn-protocols.md)) |
| Per-hop onion KEX | X25519 only | Hybrid, after external audit |
| Tenant key wrapping | not designed | Argon2id-derived KEK, no public key |
| Client-side E2EE | not designed | PQXDH structure |
| JWT / node signatures | Ed25519 | Low priority — a 2040 forgery does not break a 2026 session |
| Internal CA signatures | ECDSA P-256 | Medium-high — keys live 10+ years |

**Hybrid only, never pure PQ.** ML-KEM is young. Concatenating the classical and
post-quantum secrets in the HKDF keeps the session protected if either holds. Chrome,
Cloudflare, OpenSSH and Go all do this.

Crypto-shredding trap: wrapping a symmetric tenant key (already PQ-safe) with X25519
or RSA makes it PQ-vulnerable. Whoever captures the backup today opens it later and
the shredding achieved nothing.

---

## 9. Removing monetisation

Decision: no paid features, no tiers, no quotas
([ADR 0004](adr/0004-remove-monetisation.md)). Done: the columns, the quota checks and the
frontend components are removed (migration `011_remove_tiering`), and so are the business
chapters of [BUSINESS_AND_ROADMAP.md](archive/BUSINESS_AND_ROADMAP.md). What was removed:

- `users.tier` and the values `cloud_managed`, `managed_cloud`, `hybrid_byos`,
  `free_core`.
- `bandwidth_quota_gb`, `max_nodes`, and the quota checks in `routes/nodes.js`.
- `app_bundles.tier`.
- [BUSINESS_AND_ROADMAP.md](archive/BUSINESS_AND_ROADMAP.md) chapter 6 (subscription matrix, unit economics, Stripe
  and BTCPay, billing lifecycle) and § 5.5 (Ed25519 licensing).
- Frontend components displaying tier and quota.

Keep:

- `users.role`. Authorisation is not monetisation.
- Technical limits: rate limiting, page size, VIP pool. Infrastructure protection, not
  commercial gating.

The migration was written after every code reference was removed, not before.

---

## 10. Phases

| Phase | Duration | Content | Status |
|---|---|---|---|
| 0 | 2–3 weeks | Rate limiting, security headers, bounded lists, O(1) VIP allocation | done — `71cb108` |
| 0b | — | Peering signature verification, tenant isolation, unprivileged containers | done — `460eb6f`, `e71296b` |
| 0c | — | The four missing control plane endpoints: discovery, ACL delivery, subnet routes, onion circuits | done — `9a13e20`, `9228211`, `8bc7870`, `0b9315c` |
| 1 | 1–2 months | State out of process, HA with quorum and fencing, one database backend | in progress |
| 2 | 2–3 months | Post-quantum handshake (built, ADR 0050), external audit, reproducible builds, threat model | open |
| 3 | 3–4 months | OIDC, one-command install, one mobile client, internal DNS, federation revocation | open |
| 4 | ongoing | Governance, release cadence, security policy | open |

Monetisation removal and the application-layer decision run in parallel.

---

## 11. Code rules

Three. A formatter settles the rest.

### 11.1 Tests execute the system; they do not read its source

The suite reported 140 passing tests and an independent "victory confirmed" verdict
while missing a nonce reuse defect that removed all cryptographic protection, a data
race, an authentication bypass on every custom domain gateway, and a federation
endpoint that accepted forged tokens.

The cause is assertions of this shape:

```js
assert(ddl.includes('CREATE INDEX ... USING GIST'));
```

That passes with PostgreSQL never started. String assertions over source files are not
evidence of behaviour and are not accepted as such.

### 11.2 Reproduce the defect before fixing it

Every fix starts from a check that fails against the current code. Not "this looks
wrong" — this command produces this wrong output.

### 11.3 Never swallow an error before an irreversible step

A `catch` that does not rethrow, in front of something irreversible, is a defect by
construction. Migration 004 caught a failed coordinate copy with a log notice and then
dropped the column: 46 coordinates destroyed.

### 11.4 CI

- `go test -race` across all packages. It found a real data race on first run.
- `gofmt -l`, failing on any output.
- Backend suite run three times. Flaky tests are worse than failing ones because they
  train everyone to re-run until green.
- The committed-secrets check, which already exists as a test.

---

## 12. Deployment beyond a workstation

The development stack runs on Podman or Docker. The order of deployment targets is in
[ADR 0012](adr/0012-deployment-target-vm-first.md). For bare metal, Proxmox or a VPS:

- Compose runs unchanged on Docker Engine. Review `127.0.0.1` bindings for services
  that must be reachable.
- On Proxmox: one VM for the control plane, one for PostgreSQL, and the third etcd
  voter **outside** the Proxmox cluster. Losing the host otherwise takes quorum and
  data together.
- `charts/`, `k8s/` and `helm/` exist and have never been applied to a real cluster. Treat them as untested.
- The PostgreSQL password is written into the volume at first initialisation.
  Changing the environment variable does not rotate it; use `ALTER USER ... PASSWORD`.
- Migrating from a root container to the unprivileged image leaves volume files owned
  by root. Fix once:
  `docker run --rm -v <volume>:/data alpine chown -R 10001:10001 /data`

---

## 13. Advertised, not implemented

Features the repository description, the console or the guides offered at some point
and that do not exist in the code that runs. The console offered no more of them after
`27cc554`. The API refuses `openvpn`. Unless its row says otherwise, none of them is
available today.

| Feature | Where it was offered | What exists | Plan |
|---|---|---|---|
| OpenVPN transport | API accepted `openvpn` as transport and link mode; admin guides | Nothing. An unused config generator was removed | Left out on purpose ([ADR 0063](adr/0063-which-vpn-protocols.md)) |
| ShadowTLS, port hopping | Settings page switches, never sent to a node | Nothing | Part of the transports of section 14 |
| AmneziaWG obfuscation | Organisation transport `amneziawg` is accepted | For devices with the AmneziaWG app: available, generation 3 ([ADR 0063](adr/0063-which-vpn-protocols.md)). Between nodes: `pkg/dataplane/stealth` is tested and no node uses it | Between nodes, part of section 14 |
| Onion routing, three-hop circuits | Node toggle "onion routing", circuit command | Cell sealing in `pkg/routing` and path selection in the control plane. No circuit is ever built; the toggle is a label | Circuits over the WireGuard overlay, after an external review of `pkg/routing` |
| Tor as an exit | Discussed as an exit option | Nothing | Opt-in egress through Tor on exit bridges. Off in the strict profile |
| 3proxy | Early plans | Not present. The node's own SOCKS5 and HTTP CONNECT proxies do this job | Only if a feature the built-in proxies lack is needed |
| Post-quantum tunnel | Earlier README and marketing text | Hybrid X25519 + ML-KEM-768 handshake between nodes that both can ([ADR 0050](adr/0050-hybrid-post-quantum-handshake.md)). Identity and most signatures are classical | Section 8 |
| MTU and cipher suite settings | Settings page | The netmap carries an MTU of 1280 for every node | MTU per organisation. Cipher selection will not be offered: WireGuard has one fixed suite |
| pgBackRest backups | Admin guides | A restore verification service and a manual script | Scheduled backups with a restore test in CI |
| Patroni failover in three seconds | Admin guides | `docker/docker-compose.ha.yml`, never tested | Failover test in CI, then measured figures |
| Kernel packet acceleration (eBPF/XDP) | Earlier README | A simulation, removed | Only after the userspace data plane has measured limits |
| Cloud PC streaming | Console module | Rows pointing at a host that does not exist; off by default | Revisit after the network product is released |
| NeroDrop, App Bundles | Console modules | Removed | No plan |

---

## 14. One tunnel, several transports (design, not started)

Goal: WireGuard's speed on open networks, OpenVPN's reach (TCP, port 443, corporate
proxies) and the resistance of VLESS + REALITY to deep packet inspection and active
probing, for NeroNet's own nodes and clients.

### 14.1 Why not merge the three protocols

WireGuard, OpenVPN and VLESS are three different cryptographic designs. Combining their
handshakes would produce a new, unreviewed cryptographic protocol, which is the mistake
section 7.1 records: the in-house onion layer reused nonces. What each protocol is
good at does not live in its cryptography:

| Property | Comes from | Where it lives |
|---|---|---|
| Speed, small audited code, roaming between networks | WireGuard | The protocol itself |
| TCP, port 443, passing corporate HTTP proxies | OpenVPN | The transport underneath |
| Looking like ordinary HTTPS, surviving active probing | VLESS + REALITY | The transport underneath |

### 14.2 Design

WireGuard stays the only cryptographic protocol. Only the way its packets travel
changes, through wireguard-go's `conn.Bind` interface. The data plane already
implements it (`pkg/dataplane/bind_port.go`) and already wraps it for obfuscation
(`pkg/dataplane/stealth_bind.go`, not used by any node yet).

Transports, from fastest to most disguised. A node tries them in parallel and keeps the
first that works, then retries the faster ones in the background:

1. **Direct UDP.** Plain WireGuard.
2. **Obfuscated UDP.** AmneziaWG-style junk packets and randomised headers and sizes,
   with parameters chosen per organisation by the control plane and sent in the netmap.
3. **QUIC datagrams on UDP 443** (RFC 9221). The flow looks like an HTTP/3 site.
   Datagrams are unreliable, so tunnelled TCP does not suffer TCP-over-TCP stalls.
4. **TLS on TCP 443, REALITY-style.** The client hello matches a common browser. The
   client proves itself with an X25519 key hidden in the handshake. A connection that
   does not prove itself, including an active probe, is forwarded to a real website,
   which answers it. WireGuard packets are framed inside the stream. Also usable through
   an HTTP proxy with `CONNECT`.
5. **DERP relay over HTTPS.** Last resort. The fallback exists today; the relayed path
   has not been measured.

### 14.3 Costs and risks

- Transports 4 and 5 put tunnelled TCP inside TCP. Under loss that stalls, so they are
  fallbacks, not defaults.
- Disguise is an arms race. TLS fingerprints, packet sizes and timing need maintenance.
  A disguise nobody maintains becomes a fingerprint of its own.
- REALITY is published under MPL-2.0 (`github.com/XTLS/REALITY`). Reusing its code, or
  reimplementing it, needs a licence check against AGPL-3.0.
- A TLS endpoint on port 443 needs a real website to forward probes to, chosen per
  deployment.
- Not everybody wants traffic disguised as something else. The allowed transports are set
  per organisation, and the disguised ones are off in the strict profile.

### 14.4 Phases

Each phase ships with an overlay scenario in CI, like the existing ones, that blocks
what the transport is meant to get past.

1. The transport interface and the parallel selection, with direct UDP and DERP behind
   it. Scenario: UDP blocked between nodes, traffic still flows.
2. Obfuscated UDP. Scenario: a filter that drops WireGuard's handshake by its header.
3. TLS on TCP 443 with REALITY-style camouflage. Scenario: only TCP 443 open, and a
   probe without the key receives the real site.
4. QUIC datagrams.
5. External review of the transport layer before it is called stable.

This work starts after the WireGuard data plane is released (section 13). For
NeroNet's own nodes it replaces the separate OpenVPN and VLESS ingress listed there.
Those remain only for clients that cannot run NeroNet software.
