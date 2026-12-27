# NeroNet engineering handbook

What NeroNet is, how the parts fit together, what runs and what does not. It is written for an engineer with no prior
context. Decisions and their reasons are in [`docs/adr/`](adr/), the order of work in the [roadmap](ROADMAP.md), and
what an administrator does in the [administrator guide](en/admin-guide.md); this page does not repeat them. It gives no
counts of lines, tests or tables: they go stale, and the repository answers them.

Rewritten 2026-12-23 against the code of that day.

---

## 1. What NeroNet is

An overlay mesh network with a management console:

- **Nodes**, written in Go. A node enrols with the control plane, builds WireGuard tunnels to the peers it is allowed to
  reach, filters every packet, and can be an exit, a subnet router or a gateway for phones.
- **Control plane**, written in Node.js. It enrols nodes, holds state, compiles what each node may do, and serves the API.
- **Console**, written in React and TypeScript, in Italian and English.
- **Apps** for people: Android (`clients/android`), Windows, macOS and Linux (`cmd/neronet-*`) on one shared core. An
  iPhone uses the WireGuard app and is managed in the console.

### 1.1 Positioning

The mesh VPN market is crowded: Tailscale, NetBird, Netmaker, ZeroTier, Nebula. On the
features they have in common NeroNet is behind, with fewer resources.

NeroNet is for people who value their privacy: someone who wants their devices, and those
of family, friends or a small group, on one network that belongs to them
([ADR 0049](adr/0049-for-people-who-value-their-privacy.md)). What they need from the product, in order
of priority:

- a server of their own that is easy to install and keep up to date, and that reports to
  nobody: no usage statistics leave it;
- few records about who did what, each with a purpose, and a clear choice about how long
  they are kept;
- a connection that also works from networks that block VPNs;
- words and screens a person without a technical background understands, in Italian and
  English, meeting WCAG 2.1 AA
  ([ADR 0013](adr/0013-frontend-typescript-i18n-accessibility.md));
- a transport that can be reviewed: WireGuard for the tunnel
  ([ADR 0008](adr/0008-wireguard-data-plane-transport.md)) and an onion layer above it,
  which is the part that needs external review.

Single sign-on, roles, the tamper-evident audit trail, backup with a proven restore and
the erasure of an organisation's data by destroying its key stay: they protect a family as
well as a company.

---

## 2. Architecture

### 2.0 Current state

The compose stack starts its nodes with the data plane on (`SOVEREIGN_DATAPLANE=netstack`). **The node program on its own
starts with it off**: outside the stack, set `-dataplane netstack` (userspace, no privileges) or `tun` (an interface of
the system). With it on:

- the control plane compiles a versioned document for each node, the *netmap*: its peers, their keys and addresses, the
  policy, routes, relays and revocations. The node applies differences without dropping live sessions;
- both directions of every tunnel are filtered with that policy;
- two nodes connect directly over UDP when they can, also behind home routers, and through a relay otherwise
  ([ADR 0051](adr/0051-direct-paths-and-relay-limits.md));
- the handshake is X25519 with ML-KEM-768 between nodes that both can
  ([ADR 0050](adr/0050-hybrid-post-quantum-handshake.md));
- without the control plane a node goes on with its last netmap, and drops every peer once that is too old.

A visitor can get a pass, a WireGuard profile that reaches a few services until a time
([ADR 0090](adr/0090-a-pass-for-a-visitor.md)), and an access can have hours
([ADR 0091](adr/0091-hours-of-an-access.md)). Nodes hold to both ends by their own clock. Not yet tried on a real phone.

### 2.1 Components

```
   Go nodes and apps
        │  /v4/control/*
        ▼
   nginx (console/frontend)  ──►  Node.js API (console/backend)
        │                              │            │
        │  the console                 ▼            ▼
        ▼                         PostgreSQL     Valkey
   browser                        durable        limits, events, caches
```

`docker-compose.yml` starts `postgres`, `valkey`, `backend` and `frontend`. Example nodes (`nodes`), relays (`relays`)
and the periodic backup (`backup`) are profiles of the same file; the gateway for phones and public certificates are
files added to it. `neronet-server` installs all this for somebody who does not use a terminal
([ADR 0054](adr/0054-a-server-without-a-terminal.md)), and takes over a server that was started by hand
([ADR 0076](adr/0076-taking-over-a-server-started-by-hand.md)).

### 2.2 Go packages

| Package | Purpose |
|---|---|
| `meshnode` | A node: enrolment, heartbeat, netmap, services, decoys, things of the home network ([ADR 0058](adr/0058-things-of-the-home-network.md)) and all of it ([ADR 0061](adr/0061-whole-home-networks.md)), alerts of a storage server ([ADR 0059](adr/0059-alerts-of-the-storage-server.md)), gateway. `cmd/sovereign-node` is a thin shell around it |
| `clientcore` | What every app shares: sign-in by device, the tunnel, exits ([ADR 0040](adr/0040-one-app-every-device.md)) |
| `control` | The wire format and the client of the control plane. Its structs define the contract in `api/contract/v4` |
| `dataplane`, `acl`, `flowtable` | WireGuard, and the filter on its packets |
| `transport`, `nat`, `derp` | How packets travel: directly over UDP, or through a relay |
| `bridge`, `dns` | The node's SOCKS5 and HTTP proxies, and names |
| `crypto`, `keystore`, `posture` | Identity keys, where they are kept, what a device reports about itself |
| `membership`, `sigbundle`, `release` | Signed device lists and signed releases ([ADR 0047](adr/0047-signed-device-list.md)) |
| `killswitch`, `sockmark`, `mobile`, `profile`, `xrayconf` | Parts of single apps and of the gateway |
| `serversetup` | The guided installation |
| `desk` | The screen of a Linux computer in the browser ([ADR 0057](adr/0057-remote-desktop.md)) |
| `routing`, `management` | **Used by no program**, only by their tests: onion cells, and metrics of a removed server |

`cmd/sovereign-derp-relay` is the relay. `cmd/sovereign-security-daemon` is a module of its own: a honeypot on public
ports that nothing in the stack starts. The decoys inside the network are another thing
([ADR 0055](adr/0055-decoys.md)).

### 2.3 Backend

`routes/` checks who asks and what they may do, `services/` decides, `db/migrations/` is the schema. Read these first:

| File | Purpose |
|---|---|
| `routes/goBridge.js`, `middleware/nodeAuth.js` | Everything a node talks to |
| `services/NetmapService.js`, `AclEngine.js`, `ServiceAccess.js` | What a node is told, and why |
| `services/EnrollmentService.js`, `DeviceAdmission.js`, `RevocationEngine.js` | How devices come in, wait, and are put out |
| `services/AccountRemoval.js`, `MemberRemoval.js` | What goes with a person ([ADR 0060](adr/0060-the-last-administrator.md)) |
| `services/SessionAuthority.js`, `ConsoleSessionService.js`, `MfaSessionService.js` | Sessions and second factors |
| `services/AuditChainService.js` | The audit trail (section 6.2) |

Whoever writes node rows takes the lifecycle lock first (`EnrollmentService.transaction`), then rows in the order of
their ids, and the audit trail last. Another order deadlocks.

### 2.4 Roles

A person has a role on the platform (`super-admin` or `user`) and one in each organisation (`owner`, `admin`,
`network_admin`, `auditor`, `member`); [ADR 0030](adr/0030-iam-permissions-roles-grants.md) lists what each may do.

---

## 3. The node protocol

- **Registration proves possession of the node key**, with a nonce that is good once
  ([ADR 0017](adr/0017-node-identity-and-authentication-v2.md)).
- **What authorises it** is a pre-auth key, or the fleet token for a key the control plane does not know. A device then
  waits for an administrator unless its key was approved in advance
  ([ADR 0045](adr/0045-device-admission.md)). One that is already enrolled registers again with the proof alone.
- **Everything else takes the credential** registration returns. It names one node, and the next registration ends it.
- **A refusal says whether the node is out of the network.** The node then drops its peers and stored netmap at once, and
  asks again until it is let in.

| Endpoint under `/v4/control` | Purpose |
|---|---|
| `challenge`, `register`, `rotate-key` | Enrolment, and replacing a key ([ADR 0046](adr/0046-node-key-rotation.md)) |
| `heartbeat`, `changes` | State every 15 seconds, and a call that returns as soon as something changed |
| `netmap` | The whole document for one node |
| `sync-acls`, `sync-routes`, `discover` | Policy, routes and exits on their own, for tools and older nodes |
| `probe/*`, `decoys` | Measurements asked for in the console, and visits to a decoy |
| `relay/admission` | Asked by a relay: may this node use it |

### 3.1 Two behaviours to know before changing anything here

**ACL delivery is allow-all with no rules, enforcement is default-deny.** `pkg/acl`
denies anything no rule permits, so an empty rule set delivered to a fleet would drop all
traffic. The control plane compiles allow-all when no rules exist: a mesh with no policy
written is open, and closes when the first rule is written. Changing that default
without changing the enforcement side takes the mesh down on deploy
([ADR 0005](adr/0005-acl-delivery-allow-all-enforcement-default-deny.md)).

**Epochs are the only channel that tells a running node its policy is stale.** They are
reported in the register and heartbeat responses. A constant there makes
`hbResp.PolicyEpoch > policyEpoch` permanently false, and policy delivery works once at
enrolment and never again. It looks correct in every direct test of the sync endpoint.

### 3.2 Circuit path selection

The control plane can choose a path of three hops. **No node builds a circuit from it**, so this describes a selection.

The security decision in onion routing is which relays are chosen, not how the cell is
sealed. A circuit whose hops share an operator or an autonomous system protects nothing
against that party: they observe entry and exit and correlate directly.

Selection prefers independent hops wherever the fleet can provide them, and the response
carries a `diversity` object stating what was achieved. It does not refuse a
non-diverse path: a self-hosted mesh has one operator by definition, and onion routing
still conceals traffic from network observers and from the destination, just not from the
operator, who is the user. What must never happen is a caller believing it has anonymity
it does not.

This matters for the fleet shape the product targets. An operator running a thousand
machines across many networks gets full network diversity and no operator diversity:
strong against an ISP or a destination, weak against anyone who can compel that one
operator. Operator diversity is what a single owner cannot provide for themselves, and is
the argument for third-party exit nodes.

---

## 4. What is off, frozen or gone

| Feature | State |
|---|---|
| Onion routing | A selection of hops and tested code. No traffic uses it |
| Links from the Internet to one page | Off until an administrator chooses the entrance ([ADR 0092](adr/0092-a-link-for-somebody-who-installs-nothing.md)). Not yet tried on a real phone |
| Cloud PC | Frozen, off by default ([ADR 0010](adr/0010-freeze-cloud-pc.md)) |
| App bundles, paid tiers | Removed ([ADR 0014](adr/0014-confirm-earlier-decisions.md), [ADR 0004](adr/0004-remove-monetisation.md)) |
| Go control plane server, SQLite | Removed ([ADR 0007](adr/0007-remove-go-control-plane-server.md), [ADR 0009](adr/0009-postgresql-only.md)) |
| High availability | Designed, not built ([ADR 0001](adr/0001-no-multi-master-postgresql.md)) |
| `charts/`, `k8s/`, `helm/` | Never applied to a real cluster ([ADR 0012](adr/0012-deployment-target-vm-first.md)) |

---

## 5. Where defects were found

Each has a test that failed before the fix; read the test before changing the code beside it. The commits of September
2026 (`5c8bf07`, `e09c601`, `7dd62d4`, `460eb6f`) tell the first ones: a nonce used twice in the onion layer, secrets
with known defaults, invented numbers in the console, and routes that did not check the tenant. Since then most defects
were of three kinds: something revoked that came back by another way, an order of locks, and a message that named the
wrong cause.

---

## 6. Limits to know

### 6.1 Erasing removes rows, not every copy

Destroying an account deletes its rows and revokes its devices. The rows remain in the write-ahead log until it rotates,
in backups until they expire, and in pages that were not vacuumed.

An organisation's secrets (its identity provider's secret, authenticator seeds, provider tokens) are sealed with a key of
that organisation, wrapped with one derived from `SOVEREIGN_SHRED_KEK_SECRET`. Destroying the organisation destroys its
key. A backup from before can still open them while the wrapping key exists: rotate it (`SOVEREIGN_SHRED_KEK_PREVIOUS`)
and destroy the old value. Node rows and events are not sealed.

Destroying an organisation takes two people, both administrators for at least a day, and respects a legal hold. What one person can start alone (a personal timer,
a duress password) can be switched off for an organisation with the `regulated` profile
([ADR 0015](adr/0015-high-risk-features-on-by-default.md)).

Crypto-shredding has a trap worth stating: wrapping a symmetric organisation key
(already post-quantum safe) with X25519 or RSA makes it post-quantum vulnerable.
Whoever captures the backup today opens it later, and the shredding achieved nothing.
Derive the wrapping key from a passphrase with Argon2id, or use hybrid
X25519 + ML-KEM-1024.

### 6.2 The audit log

Each event carries an HMAC-SHA256 over its content and its predecessor's hash, keyed with
`SOVEREIGN_AUDIT_HMAC_SECRET`, which is used for nothing else. The head of the chain is
signed on request with an Ed25519 key (`SOVEREIGN_AUDIT_SIGNING_KEY`, or one generated
once into the data directory), and verification checks every signed checkpoint against
the event it covers. New records use canonical version 3, covering the organisation, event identity,
user agent, nullable field boundaries, microsecond timestamps and authenticated
metadata text. Verification compares metadata with PostgreSQL JSONB after checking
the MAC and reads events and checkpoints in one repeatable-read snapshot. Signed
checkpoints match both the event identifier and hash.

Migration 041 preserves the original hashes and checkpoints of version-1 records.
Those records have partial field coverage, shown explicitly in the console and
verification report. `SOVEREIGN_AUDIT_ACCEPT_LEGACY_CANONICAL=false` refuses their
format without deleting them. Coordinate API writers during upgrade: a version-1
record after version 2 is rejected. See [ADR 0025](adr/0025-versioned-audit-content-integrity.md)
for the format, rollout and verification limits.

What it does not do: checkpoints are not taken on a schedule, and they only mean
something if their public key is recorded somewhere the server cannot write. Events
written before the dedicated key existed were keyed with the JWT secret; they verify only
as an unbroken prefix of the chain, and `SOVEREIGN_AUDIT_ACCEPT_LEGACY=false` refuses
them. Deletion of an uncheckpointed tail cannot be established from the remaining
rows alone. Delivery is best effort; a valid report does not prove every attempted
action was recorded. Events name their organisation, and the log
can end after a time somebody chooses ([ADR 0052](adr/0052-the-history-has-an-end.md)).

### 6.3 Not there

- An external review of the cryptography, a penetration test, and a written threat model.
- Measurements of disk encryption and firewall on a device: both are reported as unknown.
- A key outside the server's own disk (KMS or HSM).
- An offsite backup unless somebody sets one up. The one the stack takes stays on the same machine.
- Post-quantum identity: the handshake is hybrid, node identity and most signatures are not.
- A public release. Until the first one, everything is built from source.

---

## 7. Data model

The schema is `console/backend/db/migrations/`, applied in order under a lock, never edited once on `main`. PostgreSQL
only. The tables to know first: `users`, `organizations`, `memberships`; `nodes`, `node_credentials`, `revoked_keys`,
`removed_node_keys`; `acl_rules`, `services`; `mesh_epochs`, which tells nodes that something changed; `audit_events`.

---

## 8. Running it

### 8.1 Local

[DEVELOPER_SETUP.md](../DEVELOPER_SETUP.md) has every step. In short:

```bash
sh scripts/dev/gen-env.sh        # writes .env with fresh secrets, never overwrites
sh scripts/dev/stack.sh up       # postgres, valkey, backend, console
sh scripts/dev/stack.sh nodes    # example nodes
sh scripts/dev/stack.sh status
```

### 8.2 Configuration that matters

| Variable | Effect if wrong |
|---|---|
| `SOVEREIGN_TRUST_PROXY_HOPS` | Too low: every request reports the proxy address, so rate limiting buckets the whole world together. Too high: a client forges `X-Forwarded-For` and bypasses the limiter |
| `SOVEREIGN_REGISTRATION_TOKEN` | Unset in production: nodes enrol only with a pre-auth key. It authorises enrolling new keys, nothing else: nodes still prove possession of their key, and use their own credential afterwards |
| `SOVEREIGN_VALKEY_NAMESPACE` | Unset with a shared Valkey: deployments cross-talk. `{pid}` is substituted |
| `SOVEREIGN_DATA_DIR` | Wrong: the control plane key and the federation identity land outside the volume. Without the first one the backend does not start again once nodes have enrolled |
| `SOVEREIGN_NAME_LISTS` | Another place with the same files of names, for a server without the Internet ([ADR 0072](adr/0072-names-that-are-not-answered.md)). Use https: with plain http, anybody on the way can change them |
| `SOVEREIGN_FEATURE_CLOUD_PC` | Off by default. Turning it on exposes a feature that cannot stream and is not supported |
| `PGSSL_INSECURE` | Refused in production |

### 8.3 Known operational traps

- The PostgreSQL password is written into the volume at first initialisation. Changing
  the environment variable does not rotate it; use `ALTER USER`.
- Rootless Podman starts nothing after a reboot: see [HEALTH.md](../scripts/ops/HEALTH.md).
- Update the console before the nodes.
- The backup runs only with `NERONET_BACKUP=on` in `.env` ([backup and restore](en/backup-restore.md)). A server
  installed with `neronet-server` starts it by itself.
- `.env` is **not** in the backup. Keep a copy somewhere else: without the `SOVEREIGN_SHRED_KEK_SECRET` in it nobody can
  open the sealed secrets of a restored database, and without its restic password nobody can open the backup.
- Two machines with a copy of one identity file end each other's credential in turn.

---

## 9. Testing

| Suite | Command |
|---|---|
| Backend, against a real PostgreSQL and Valkey | `sh scripts/dev/test-backend.sh` |
| Frontend | `sh scripts/dev/test-frontend.sh` |
| Go, with the race detector | `sh scripts/dev/test-go.sh` |

`.github/workflows/ci.yml` runs them, and then whole systems: a stack with nodes and traffic, NeroFS over NeroNet, a
backup that is destroyed and restored, a server installed, updated and moved, and certificates from a test authority. The
apps have workflows of their own.

### 9.1 Test rules

**Tests execute the system; they do not read its source.** An earlier suite reported 140
passing tests and an independent "victory confirmed" verdict while missing nonce reuse, a
data race, an authentication bypass and a federation endpoint accepting forged tokens.
The cause was assertions of the form
`assert(ddl.includes('CREATE INDEX ... USING GIST'))`, which pass with PostgreSQL never
started. Test suites that did not execute the product have been removed.

**Reproduce the defect before fixing it.** Every fix starts from a check that fails
against current code.

**Never swallow an error before an irreversible step.** Migration 004 caught a failed
coordinate copy with a log notice and dropped the column anyway: 46 coordinates
destroyed.

### 9.2 Flakiness

A test that fails now and then is worse than one that fails: it teaches everyone to run again until it is green. Every
test process has its own database and Valkey namespace. Find the cause; do not repeat the run.

---

## 10. Reading order for a new engineer

1. This page, then ADR [0049](adr/0049-for-people-who-value-their-privacy.md) (who it is for),
   [0020](adr/0020-data-plane.md) (the tunnel), [0017](adr/0017-node-identity-and-authentication-v2.md) (identity) and
   [0045](adr/0045-device-admission.md) (who comes in).
2. `pkg/meshnode/node.go` and `pkg/meshnode/dataplane.go`: what a node does.
3. `console/backend/routes/goBridge.js` and `services/NetmapService.js`: what it is told.
4. The [roadmap](ROADMAP.md): what comes next.
